import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import {
  OKX_ACCOUNT_FILE,
  OkxAccountDenied,
  createManagedOkxAccountHandler,
  createOkxAccount,
  maskOkx,
  verifyOkxAccount,
  type OkxAccountTarget,
} from '../src/live/okx-account.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { createNativeSpreadDetails } from '../src/native-spread/details.ts';

const VALID_INPUT = {
  apiKey: 'okx-key-1234567890',
  apiSecret: 'okx-secret-abcdef1234567890',
  passphrase: 'My Okx Pass 2026!',
  accountMode: 'cross' as const,
};

function okxJson(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

test('verifyOkxAccount：正常核验、50102 时钟校正重试、权限/IP/账户模式拒绝与临时不可用区分', async () => {
  const signal = AbortSignal.timeout(5_000);
  // 1) 正常通过
  const ok = await verifyOkxAccount(VALID_INPUT, signal, {
    fetchImpl: async url => {
      assert.equal(url, 'https://www.okx.com/api/v5/account/config');
      return okxJson({ code: '0', msg: '', data: [{ uid: '202600018888', perm: 'read_only,trade', ip: '1.2.3.4', acctLv: '2', posMode: 'net_mode' }] });
    },
  });
  assert.deepEqual(ok, { userId: '202600018888', warnings: [] });

  // 2) 50102 时间戳错误后自动拉取 /api/v5/public/time 校正一次并重试成功
  const seenUrls: string[] = [];
  let attempts = 0;
  const synced = await verifyOkxAccount(VALID_INPUT, signal, {
    now: () => 1_796_700_000_000,
    fetchImpl: async url => {
      seenUrls.push(url);
      if (url.endsWith('/api/v5/public/time')) {
        return okxJson({ code: '0', msg: '', data: [{ ts: String(1_796_700_045_000) }] });
      }
      attempts += 1;
      if (attempts === 1) return okxJson({ code: '50102', msg: 'Timestamp request expired', data: [] }, 401);
      return okxJson({ code: '0', msg: '', data: [{ uid: '202600019999', perm: 'read_only,trade', ip: '5.6.7.8', acctLv: '3', posMode: 'long_short_mode' }] });
    },
  });
  assert.equal(synced.userId, '202600019999');
  assert.deepEqual(seenUrls, [
    'https://www.okx.com/api/v5/account/config',
    'https://www.okx.com/api/v5/public/time',
    'https://www.okx.com/api/v5/account/config',
  ]);

  // 3) 开启提现权限、缺交易权限、未绑 IP、acctLv=1 或交易所明确拒签码 -> OkxAccountDenied
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, {
      fetchImpl: async () => okxJson({ code: '0', data: [{ uid: '12345678', perm: 'read_only,trade,withdraw', ip: '1.2.3.4', acctLv: '2', posMode: 'net_mode' }] }),
    }),
    err => err instanceof OkxAccountDenied && /关闭：提现/.test(err.message),
  );
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, {
      fetchImpl: async () => okxJson({ code: '0', data: [{ uid: '12345678', perm: 'read_only,trade', ip: '', acctLv: '2', posMode: 'net_mode' }] }),
    }),
    err => err instanceof OkxAccountDenied && /未绑定 IP/.test(err.message),
  );
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, {
      fetchImpl: async () => okxJson({ code: '0', data: [{ uid: '12345678', perm: 'read_only,trade', ip: '1.2.3.4', acctLv: '1', posMode: 'net_mode' }] }),
    }),
    err => err instanceof OkxAccountDenied && /acctLv 2 或 3/.test(err.message),
  );
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, {
      fetchImpl: async () => okxJson({ code: '50110', msg: 'IP not allowed', data: [] }, 401),
    }),
    err => err instanceof OkxAccountDenied && /白名单/.test(err.message),
  );

  // 4) 非数字 UID 与 okx.ts 口径对齐被拒绝；500 或 429 属于暂时无法核实（不是 OkxAccountDenied）
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, {
      fetchImpl: async () => okxJson({ code: '0', data: [{ uid: 'abc-123', perm: 'read_only,trade', ip: '1.2.3.4', acctLv: '2', posMode: 'net_mode' }] }),
    }),
    err => err instanceof Error && !(err instanceof OkxAccountDenied) && /UID/.test(err.message),
  );
  await assert.rejects(
    verifyOkxAccount(VALID_INPUT, signal, { fetchImpl: async () => okxJson({ code: '50011', msg: 'Too many requests' }, 429) }),
    err => err instanceof Error && !(err instanceof OkxAccountDenied) && /暂时无法/.test(err.message),
  );
});

test('createOkxAccount：保存/模式切换升版/移除/L207 删文件吊销/409 account_busy 且不泄漏明文', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-okx-account-'));
  let now = 1_796_700_000_000;
  let busy = false;
  const targets: OkxAccountTarget[] = [];
  const logs: string[] = [];
  const account = createOkxAccount({
    dir,
    now: () => now,
    log: line => logs.push(line),
    beforeChange: () => {
      if (busy) throw new ContractError(409, 'account_busy', '该 OKX 账户有未结束任务');
    },
    onChange: target => targets.push(target),
    verify: async () => ({ userId: '202600018888', warnings: [] }),
  });
  try {
    assert.equal(account.view().configured, false);
    assert.equal(account.view().managed, false);
    assert.equal(account.credentials(), null);

    // 校验格式：Passphrase 短于 8 位或带首尾空格拒绝，中间带空格合法
    await assert.rejects(account.update({ ...VALID_INPUT, passphrase: 'short' }), err => err instanceof ContractError && err.status === 400);
    await assert.rejects(account.update({ ...VALID_INPUT, passphrase: ' leadingSpace1' }), err => err instanceof ContractError && err.status === 400);
    await assert.rejects(account.update({ ...VALID_INPUT, accountMode: 'hedge' }), err => err instanceof ContractError && err.status === 400);

    // 首次保存（默认全仓 cross）
    await account.update({ apiKey: VALID_INPUT.apiKey, apiSecret: VALID_INPUT.apiSecret, passphrase: VALID_INPUT.passphrase });
    const file = join(dir, OKX_ACCOUNT_FILE);
    const savedRaw = readFileSync(file, 'utf8');
    assert.ok(savedRaw.includes('"accountMode":"cross"'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
    const v1 = account.view();
    assert.equal(v1.configured, true);
    assert.equal(v1.accountMode, 'cross');
    assert.equal(v1.userIdMasked, maskOkx('202600018888'));
    assert.equal(v1.credentialVersion, 1);
    assert.equal(JSON.stringify(v1).includes(VALID_INPUT.apiSecret), false);
    assert.equal(JSON.stringify(v1).includes(VALID_INPUT.passphrase), false);
    assert.equal(logs.join('\n').includes(VALID_INPUT.apiSecret), false);
    assert.equal(logs.join('\n').includes(VALID_INPUT.passphrase), false);
    assert.deepEqual(targets.at(-1), { action: 'register', accountId: '202600018888', accountMode: 'cross', credentialVersion: 1 });

    // 仅切换保证金模式为 isolated -> 升 credentialVersion 并通知执行器
    now += 5_000;
    await account.update({ ...VALID_INPUT, accountMode: 'isolated' });
    assert.equal(account.view().accountMode, 'isolated');
    assert.equal(account.view().credentialVersion, 2);
    assert.deepEqual(targets.at(-1), { action: 'register', accountId: '202600018888', accountMode: 'isolated', credentialVersion: 2 });

    // 连接器 available 钩子随账户凭据动态联动
    const connector = createOkxConnector({
      nativeSpreads: true,
      available: () => account.credentials() !== null,
      credentials: () => {
        const current = account.credentials();
        if (!current) throw new Error('missing');
        return current;
      },
    });
    assert.equal(connector.available?.(), true);

    // 账户忙碌时拒绝更换与移除（409 account_busy）
    busy = true;
    now += 5_000;
    await assert.rejects(account.update({ ...VALID_INPUT, accountMode: 'cross' }), err => err instanceof ContractError && err.status === 409 && err.code === 'account_busy');
    await assert.rejects(account.remove({}), err => err instanceof ContractError && err.status === 409 && err.code === 'account_busy');
    busy = false;

    // L207：从磁盘删除文件即立即吊销内存凭据
    unlinkSync(file);
    assert.equal(account.credentials(), null);
    assert.equal(connector.available?.(), false);
    assert.equal(account.view().configured, false);

    // 重新保存再通过接口移除
    now += 5_000;
    await account.update(VALID_INPUT);
    assert.equal(account.view().credentialVersion, 3);
    await account.remove({});
    assert.equal(account.view().configured, false);
    assert.deepEqual(targets.at(-1), { action: 'unregister' });
  } finally {
    account.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createManagedOkxAccountHandler：oil 托管只读视图与写删 409 okx_managed_by_oil 拒绝', async () => {
  const active = createManagedOkxAccountHandler({ accountId: '202600018888', accountMode: 'cross', active: true, oilDisabled: false });
  assert.equal(active.view().managed, true);
  assert.equal(active.view().managedBy, 'oil');
  assert.equal(active.view().configured, true);
  assert.equal(active.view().status, 'ready');
  assert.equal(active.view().accountMode, 'cross');
  assert.equal(active.view().userIdMasked, maskOkx('202600018888'));
  await assert.rejects(active.update(VALID_INPUT), err => err instanceof ContractError && err.status === 409 && err.code === 'okx_managed_by_oil');
  await assert.rejects(active.remove({}), err => err instanceof ContractError && err.status === 409 && err.code === 'okx_managed_by_oil');

  const disabled = createManagedOkxAccountHandler({ accountId: '202600018888', accountMode: 'isolated', active: false, oilDisabled: true });
  assert.equal(disabled.view().managed, true);
  assert.equal(disabled.view().oilDisabled, true);
  assert.equal(disabled.view().configured, false);
  assert.equal(disabled.view().status, 'missing');
  assert.match(disabled.view().error, /原油模块/);
});

test('nativeDetails 接入动态 okxConnector：无 oil 配置时详情正确返回 OKX 持仓与合约品类', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-okx-details-'));
  const account = createOkxAccount({
    dir,
    verify: async () => ({ userId: '202600018888', warnings: [] }),
  });
  try {
    await account.update(VALID_INPUT);
    const okxFetch: typeof fetch = async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/v5/public/instruments')) {
        return okxJson({
          code: '0',
          data: [{
            instId: 'BTC-USDT-SWAP', instType: 'SWAP', settleCcy: 'USDT', ctType: 'linear', ctValCcy: 'BTC',
            state: 'live', ruleType: 'normal', instCategory: '1', expTime: '',
            ctVal: '0.01', ctMult: '1', tickSz: '0.1', lotSz: '1', minSz: '1', maxLmtSz: '10000', maxMktSz: '1000',
          }],
        });
      }
      if (url.includes('/api/v5/market/books')) {
        return okxJson({ code: '0', data: [{ bids: [['90000', '10', '0', '1']], asks: [['90001', '10', '0', '1']], ts: String(Date.now()) }] });
      }
      if (url.includes('/api/v5/public/funding-rate')) {
        return okxJson({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', fundingRate: '0.0001', fundingTime: String(Date.now() + 3_600_000), nextFundingTime: String(Date.now() + 32_400_000) }] });
      }
      if (url.includes('/api/v5/public/mark-price')) {
        return okxJson({ code: '0', data: [{ instId: 'BTC-USDT-SWAP', markPx: '90000.5' }] });
      }
      if (url.includes('/api/v5/account/config')) {
        return okxJson({ code: '0', data: [{ uid: '202600018888', perm: 'read_only,trade', ip: '1.2.3.4', acctLv: '2', posMode: 'net_mode' }] });
      }
      if (url.includes('/api/v5/account/positions')) {
        return okxJson({
          code: '0',
          data: [{
            instId: 'BTC-USDT-SWAP', instType: 'SWAP', ccy: 'USDT', posSide: 'net', pos: '5', mgnMode: 'cross', avgPx: '89500', upl: '25.0',
          }],
        });
      }
      if (url.includes('/api/v5/trade/orders-pending') || url.includes('/api/v5/trade/orders-algo-pending')) {
        return okxJson({ code: '0', data: [] });
      }
      if (url.includes('fapi.binance.com/fapi/v1/depth')) {
        return okxJson({ bids: [['89998', '1']], asks: [['89999', '1']] });
      }
      if (url.includes('fapi.binance.com/fapi/v1/premiumIndex')) {
        return okxJson({ symbol: 'BTCUSDT', markPrice: '89998.5', indexPrice: '89998', lastFundingRate: '0.0001', nextFundingTime: Date.now() + 3_600_000 });
      }
      if (url.includes('fapi.binance.com/fapi/v1/fundingInfo')) {
        return okxJson([]);
      }
      return okxJson({ code: '0', data: [] });
    };
    const okxConnector = createOkxConnector({
      nativeSpreads: true,
      available: () => account.credentials() !== null,
      credentials: binding => {
        const current = account.credentials();
        if (!current || current.userId !== binding.accountId || current.accountMode !== binding.accountMode || current.credentialVersion !== binding.credentialVersion) {
          throw new Error('missing');
        }
        return current;
      },
      fetchImpl: okxFetch,
    });
    const details = createNativeSpreadDetails({
      fetchImpl: okxFetch,
      variationalFetch: async () => { throw new Error('unused'); },
      variationalSession: { tradingCredentials: () => null },
      connectors: [okxConnector],
      accounts: () => [{ venue: 'okx', environment: 'mainnet', accountId: '202600018888', accountMode: 'cross', credentialVersion: 1 }],
    });
    const result = await details({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'okx', quantity: '0.05' }, AbortSignal.timeout(5_000));
    assert.equal(result.short.assetClass, 'crypto');
    assert.deepEqual(result.short.position, { side: 'long', quantity: '0.05' });
  } finally {
    account.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-4 verifyOkxAccount：严格 net.isIP 校验拒绝通配符/CIDR/空项，允许合法 IPv4/IPv6 列表', async () => {
  const signal = AbortSignal.timeout(5_000);
  for (const badIp of ['*', '0.0.0.0/0', '::/0', '*,1.2.3.4', '1.2.3.4,', '1.2.3.4,not-ip']) {
    await assert.rejects(
      verifyOkxAccount(VALID_INPUT, signal, {
        fetchImpl: async () => okxJson({ code: '0', data: [{ uid: '12345678', perm: 'read_only,trade', ip: badIp, acctLv: '2', posMode: 'net_mode' }] }),
      }),
      err => err instanceof OkxAccountDenied && /IP/.test(err.message),
      `ip=${badIp}`,
    );
  }
  const ok = await verifyOkxAccount(VALID_INPUT, signal, {
    fetchImpl: async () => okxJson({ code: '0', data: [{ uid: '12345678', perm: 'read_only,trade', ip: '1.2.3.4, 2001:db8::1', acctLv: '2', posMode: 'net_mode' }] }),
  });
  assert.equal(ok.userId, '12345678');
});
