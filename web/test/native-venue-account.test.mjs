import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../src/api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../src/shared/step-up-client.ts';
import {
  NATIVE_ACCOUNT_VENUES, VENUE_ACCOUNT_SPECS, classifyNativeAccountWriteFailure, isDefinitiveAccountRejection,
  nativeAccountReloadDisabledReason, nativeAccountRemoveDisabledReason, nativeAccountSaveDisabledReason,
  parseCexAccountsView, parseVenueAccountView, venueAccountSummary,
} from '../src/native-spread/native-venue-account.ts';

const USER = `0x${'Ab'.repeat(20)}`, SIGNER = `0x${'cd'.repeat(20)}`, KEY = '11'.repeat(32);
const asterReady = { available: true, configured: true, status: 'ready', userMasked: '0xabab…abab', signerMasked: '0xcdcd…cdcd', savedAt: 1_796_700_000_000, credentialVersion: 2, error: '' };

test('Aster / Bitget 账户视图：只认打码标识与已知状态，读不懂就报错而不是猜', () => {
  assert.deepEqual(parseVenueAccountView('aster')(asterReady), {
    available: true, configured: true, status: 'ready', managed: false, oilDisabled: false, accountMode: null,
    masked: [{ label: '交易账户', value: '0xabab…abab' }, { label: 'API 钱包', value: '0xcdcd…cdcd' }],
    savedAt: new Date(1_796_700_000_000).toISOString(), validUntil: null, signerProblem: null, warnings: [], error: '', accountSync: null,
  });
  // 完整地址、私钥、密钥样的文本不会被带进页面状态。
  const leaky = parseVenueAccountView('aster')({ ...asterReady, userMasked: USER, signerMasked: `0x${KEY}`, privateKey: KEY, savedAt: 'soon', accountSync: 'failed', error: 'x'.repeat(500) });
  assert.deepEqual([leaky.masked, leaky.savedAt, leaky.accountSync, leaky.error.length], [[], null, 'failed', 300]);
  assert.equal(JSON.stringify(leaky).includes(KEY), false);
  const bitget = parseVenueAccountView('bitget')({ available: true, configured: true, status: 'ready', userIdMasked: '12…89', apiKeyMasked: 'bg_a…f00d', apiSecret: 'secret', passphrase: 'pass', savedAt: '2026-12-08T01:00:00.000Z', warnings: ['该 API Key 带提现权限', 7] });
  assert.deepEqual(bitget.warnings, ['该 API Key 带提现权限']);
  assert.deepEqual(bitget.masked, [{ label: '账户 UID', value: '12…89' }, { label: 'API Key', value: 'bg_a…f00d' }]);
  assert.equal(JSON.stringify(bitget).includes('secret') || JSON.stringify(bitget).includes('pass'), false);
  for (const venue of NATIVE_ACCOUNT_VENUES) {
    const parse = parseVenueAccountView(venue);
    assert.equal(parse({ available: true, configured: false, status: 'missing' }).configured, false);
    for (const bad of [null, [], 'x', {}, { ...asterReady, status: 'active' }, { ...asterReady, configured: false }, { ...asterReady, status: 'missing' }, { ...asterReady, available: 'yes' }]) {
      assert.throws(() => parse(bad), /账户状态/);
    }
    assert.equal(VENUE_ACCOUNT_SPECS[venue].endpoint, `/api/native-spread/${venue}-account`);
    assert.equal(VENUE_ACCOUNT_SPECS[venue].removeEndpoint, `/api/native-spread/${venue}-account/remove`);
  }
  assert.equal(venueAccountSummary('aster', null, false), '读取账户状态中…');
  assert.equal(venueAccountSummary('aster', null, true), '账户状态读取失败');
  assert.equal(venueAccountSummary('aster', { ...parseVenueAccountView('aster')(asterReady), accountSync: 'retrying' }, false), '已配置 · 交易账户 0xabab…abab · 执行账户待同步');
});

test('Aster 账户表单：账户与 API 钱包地址须不同，私钥须是 64 位十六进制', () => {
  const build = VENUE_ACCOUNT_SPECS.aster.build;
  assert.deepEqual(build({ user: ` ${USER} `, signer: SIGNER, privateKey: ` 0x${KEY} ` }), { ok: true, body: { user: USER, signer: SIGNER, privateKey: `0x${KEY}` } });
  const field = values => { const result = build(values); return result.ok ? 'ok' : result.field; };
  assert.equal(field({ user: '0x12', signer: SIGNER, privateKey: KEY }), 'user');
  assert.equal(field({ user: USER, signer: '', privateKey: KEY }), 'signer');
  assert.equal(field({ user: USER, signer: USER.toLowerCase(), privateKey: KEY }), 'signer');
  assert.equal(field({ user: USER, signer: SIGNER, privateKey: SIGNER }), 'privateKey');
  assert.equal(field({ user: USER, signer: SIGNER, privateKey: 'zz'.repeat(32) }), 'privateKey');
  assert.equal(field({}), 'user');
});

test('Bitget 账户表单：三项都要填，密钥不含空白，口令首尾不带空格', () => {
  const build = VENUE_ACCOUNT_SPECS.bitget.build;
  assert.deepEqual(build({ apiKey: ' bg_abc ', apiSecret: ' s3cr3t ', passphrase: 'myPass1' }), { ok: true, body: { apiKey: 'bg_abc', apiSecret: 's3cr3t', passphrase: 'myPass1' } });
  assert.equal(build({ apiKey: 'bg', apiSecret: 's', passphrase: 'my pass' }).ok, false);
  const field = values => { const result = build(values); return result.ok ? 'ok' : result.field; };
  assert.equal(field({ apiKey: '', apiSecret: 's', passphrase: 'p' }), 'apiKey');
  assert.equal(field({ apiKey: 'bg abc', apiSecret: 's', passphrase: 'p' }), 'apiKey');
  assert.equal(field({ apiKey: 'bg', apiSecret: '密钥', passphrase: 'p' }), 'apiSecret');
  assert.equal(field({ apiKey: 'bg', apiSecret: 's', passphrase: '' }), 'passphrase');
  assert.equal(field({ apiKey: 'bg', apiSecret: 's', passphrase: ' p' }), 'passphrase');
});

test('Gate / Lighter / Lighter RH / Hyperliquid XYZ 账户视图与表单校验', () => {
  // Gate
  const gateView = parseVenueAccountView('gate')({ available: true, configured: true, status: 'ready', userIdMasked: '10…86', apiKeyMasked: 'gt_1…99ab', apiSecret: 'top-secret', savedAt: 1_796_700_000_000 });
  assert.deepEqual(gateView.masked, [{ label: '账户 UID', value: '10…86' }, { label: 'API Key', value: 'gt_1…99ab' }]);
  assert.equal(JSON.stringify(gateView).includes('top-secret'), false);
  assert.deepEqual(VENUE_ACCOUNT_SPECS.gate.build({ apiKey: ' gt_key ', apiSecret: ' gt_sec ' }), { ok: true, body: { apiKey: 'gt_key', apiSecret: 'gt_sec' } });
  assert.equal(VENUE_ACCOUNT_SPECS.gate.build({ apiKey: '', apiSecret: 's' }).ok, false);
  assert.equal(VENUE_ACCOUNT_SPECS.gate.build({ apiKey: 'k', apiSecret: 'bad secret' }).ok, false);

  // Lighter & Lighter RH
  const lighterKey = 'a'.repeat(80);
  const rhView = parseVenueAccountView('rh-lighter')({
    available: true, configured: true, status: 'ready',
    accountIndexMasked: '12…89', apiKeyIndex: 12, privateKey: lighterKey,
    signerProblem: '缺少 lighter-signer.wasm', updatedAt: '2026-12-08T02:00:00.000Z',
  });
  assert.deepEqual(rhView.masked, [{ label: '账户编号', value: '12…89' }, { label: '密钥编号', value: '#12' }]);
  assert.equal(rhView.signerProblem, '缺少 lighter-signer.wasm');
  assert.equal(rhView.savedAt, '2026-12-08T02:00:00.000Z');
  assert.equal(JSON.stringify(rhView).includes(lighterKey), false);
  assert.deepEqual(VENUE_ACCOUNT_SPECS.lighter.build({ accountIndex: '12345', apiKeyIndex: '157', privateKey: lighterKey.toUpperCase() }), {
    ok: true, body: { accountIndex: 12345, apiKeyIndex: 157, privateKey: lighterKey },
  });
  assert.equal(VENUE_ACCOUNT_SPECS['rh-lighter'].build({ accountIndex: '12345', apiKeyIndex: '157', privateKey: lighterKey }).ok, false, 'RH 拒绝保留编号 157');
  assert.equal(VENUE_ACCOUNT_SPECS.lighter.build({ accountIndex: '0', apiKeyIndex: '4', privateKey: lighterKey }).ok, false);
  assert.equal(VENUE_ACCOUNT_SPECS.lighter.build({ accountIndex: '10', apiKeyIndex: '3', privateKey: lighterKey }).ok, false);
  assert.equal(VENUE_ACCOUNT_SPECS.lighter.build({ accountIndex: '10', apiKeyIndex: '4', privateKey: '0x' + lighterKey }).ok, false);
  assert.ok(VENUE_ACCOUNT_SPECS.lighter.notice && VENUE_ACCOUNT_SPECS['rh-lighter'].notice);

  // Hyperliquid XYZ
  const xyzView = parseVenueAccountView('hl-xyz')({
    available: true, configured: true, status: 'expired',
    addressMasked: '0xabab…abab', masterMasked: '0xcdcd…cdcd', agentMasked: '0xefef…efef',
    validUntil: 1_796_700_000_000, updatedAt: 1_796_600_000_000, privateKey: KEY,
  });
  assert.equal(xyzView.status, 'expired');
  assert.equal(xyzView.validUntil, new Date(1_796_700_000_000).toISOString());
  assert.equal(xyzView.masked.length, 3);
  assert.equal(JSON.stringify(xyzView).includes(KEY), false);
  assert.equal(venueAccountSummary('hl-xyz', xyzView, false), '授权已过期 · 交易账户 0xabab…abab');
  assert.deepEqual(VENUE_ACCOUNT_SPECS['hl-xyz'].build({ address: USER, master: '', privateKey: KEY }), { ok: true, body: { address: USER, privateKey: KEY } });
  assert.deepEqual(VENUE_ACCOUNT_SPECS['hl-xyz'].build({ address: USER, master: SIGNER, privateKey: KEY }), { ok: true, body: { address: USER, master: SIGNER, privateKey: KEY } });
  assert.equal(VENUE_ACCOUNT_SPECS['hl-xyz'].build({ address: USER, master: USER.toLowerCase(), privateKey: KEY }).ok, false);
  assert.equal(VENUE_ACCOUNT_SPECS['hl-xyz'].build({ address: USER, master: '0x12', privateKey: KEY }).ok, false);
});

test('OKX 账户视图、托管只读态、表单校验与主 CEX 托管视图', () => {
  const okxView = parseVenueAccountView('okx')({
    available: true, configured: true, status: 'ready', managed: false,
    userIdMasked: '2026…8888', apiKeyMasked: 'okx1…9999', accountMode: 'isolated',
    apiSecret: 'super-secret', passphrase: 'My Pass 2026', savedAt: '2026-12-12T00:00:00.000Z',
  });
  assert.equal(okxView.managed, false);
  assert.equal(okxView.accountMode, 'isolated');
  assert.deepEqual(okxView.masked, [
    { label: '账户 UID', value: '2026…8888' },
    { label: 'API Key', value: 'okx1…9999' },
    { label: '保证金模式', value: '逐仓（isolated）' },
  ]);
  assert.equal(JSON.stringify(okxView).includes('super-secret') || JSON.stringify(okxView).includes('My Pass 2026'), false);
  assert.equal(venueAccountSummary('okx', okxView, false), '已配置 · 账户 UID 2026…8888 · 模式 逐仓（isolated）');

  const managedView = parseVenueAccountView('okx')({
    available: true, configured: true, status: 'ready', managed: true, oilDisabled: false,
    userIdMasked: '2026…8888', accountMode: 'cross',
  });
  assert.equal(managedView.managed, true);
  assert.match(venueAccountSummary('okx', managedView, false), /已由执行配置托管/);

  const build = VENUE_ACCOUNT_SPECS.okx.build;
  assert.deepEqual(build({ apiKey: ' okx_key ', apiSecret: ' okx_sec ', passphrase: 'My Pass 2026', accountMode: 'isolated' }), {
    ok: true, body: { apiKey: 'okx_key', apiSecret: 'okx_sec', passphrase: 'My Pass 2026', accountMode: 'isolated' },
  });
  assert.equal(build({ apiKey: 'okx_key', apiSecret: 'okx_sec', passphrase: 'short', accountMode: 'cross' }).ok, false);
  assert.equal(build({ apiKey: 'okx_key', apiSecret: 'okx_sec', passphrase: ' leadspace1', accountMode: 'cross' }).ok, false);
  assert.equal(build({ apiKey: 'okx_key', apiSecret: 'okx_sec', passphrase: 'My Pass 2026', accountMode: 'hedge' }).ok, false);

  const cex = parseCexAccountsView({
    binance: { venue: 'binance', managedByOil: true, oilDisabled: false, active: true, accountIdMasked: 'bn12…7890', accountMode: 'standard' },
    bybit: { venue: 'bybit', managedByOil: false, oilDisabled: false, active: false, accountIdMasked: null, accountMode: null },
    okx: { venue: 'okx', managedByOil: false, oilDisabled: false, active: true, accountIdMasked: '2026…8888', accountMode: 'cross' },
  });
  assert.equal(cex.binance.managedByOil, true);
  assert.equal(cex.binance.accountIdMasked, 'bn12…7890');
  assert.equal(cex.bybit.managedByOil, false);
  assert.throws(() => parseCexAccountsView({}), /状态无法识别/);
});

test('Web P1-6：isDefinitiveAccountRejection 仅非 408 的 4xx 且带 code 判明确拒收，5xx/408/无 code 按结果未确认处理', () => {
  assert.equal(isDefinitiveAccountRejection(400, 'invalid_value'), true);
  assert.equal(isDefinitiveAccountRejection(409, 'account_busy'), true);
  assert.equal(isDefinitiveAccountRejection(422, 'bad_key'), true);
  assert.equal(isDefinitiveAccountRejection(429, 'rate_limited'), true);
  // 5xx / 408 即使带 code 也不得视为明确拒收，须触发 needsReload
  assert.equal(isDefinitiveAccountRejection(500, 'internal_error'), false);
  assert.equal(isDefinitiveAccountRejection(503, 'service_unavailable'), false);
  assert.equal(isDefinitiveAccountRejection(504, 'gateway_timeout'), false);
  assert.equal(isDefinitiveAccountRejection(408, 'request_timeout'), false);
  assert.equal(isDefinitiveAccountRejection(400, undefined), false);
  assert.equal(isDefinitiveAccountRejection(400, ''), false);
});

test('#85 P1-2 / P1-4：classifyNativeAccountWriteFailure 放行 Step-Up 取消/不可用与明确 4xx，不触发 needsReload 自锁', () => {
  const cancelled = classifyNativeAccountWriteFailure(new StepUpCancelledError('已取消高危操作二次校验，未重发请求'));
  assert.deepEqual(cancelled, { expired: false, message: '已取消高危操作二次校验，未重发请求', needsReload: false });

  const unavailable = classifyNativeAccountWriteFailure(new StepUpUnavailableError('二次校验弹窗渲染异常'));
  assert.deepEqual(unavailable, { expired: false, message: '二次校验弹窗渲染异常', needsReload: false });

  assert.deepEqual(classifyNativeAccountWriteFailure(new ApiError('登录失效', 401, 'unauthorized')), { expired: true });
  assert.deepEqual(classifyNativeAccountWriteFailure(new ApiError('密钥无效', 400, 'invalid_key')), {
    expired: false, message: '密钥无效', needsReload: false,
  });
  assert.deepEqual(classifyNativeAccountWriteFailure(new ApiError('网关超时', 504, 'gateway_timeout')), {
    expired: false, message: '操作结果未确认，请刷新状态后再重试。', needsReload: true,
  });
  assert.deepEqual(classifyNativeAccountWriteFailure(new Error('network reset')), {
    expired: false, message: '操作结果未确认，请刷新状态后再重试。', needsReload: true,
  });
});

test('P2-15：nativeAccountSaveDisabledReason / Reload / Remove 动态生成禁用按钮阻断原因 title', () => {
  const readyView = { available: true };
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: 'loading', view: null, managed: false, needsReload: false, filled: false }),
    '正在读取账户状态，请稍候',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: 'saving', view: readyView, managed: false, needsReload: false, filled: true }),
    '正在核实并保存账户，请稍候',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: null, view: readyView, managed: true, needsReload: false, filled: true }),
    '当前账户由执行账户配置托管，无需在此保存',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: null, view: readyView, managed: false, needsReload: true, filled: true }),
    '上次操作结果未确认或读取失败，请先点击“刷新状态”',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: null, view: { available: false }, managed: false, needsReload: false, filled: true }),
    '当前环境无法配置该交易所账户',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: null, view: readyView, managed: false, needsReload: false, filled: false, missingLabels: ['API Key', 'Secret Key'] }),
    '请先填写必填项：API Key、Secret Key',
  );
  assert.equal(
    nativeAccountSaveDisabledReason({ busy: null, view: readyView, managed: false, needsReload: false, filled: true, missingLabels: [] }),
    undefined,
  );

  assert.equal(nativeAccountReloadDisabledReason('loading'), '正在读取账户状态，请稍候');
  assert.equal(nativeAccountReloadDisabledReason(null), undefined);
  assert.equal(nativeAccountRemoveDisabledReason({ busy: 'removing', needsReload: false }), '正在移除账户，请稍候');
  assert.equal(nativeAccountRemoveDisabledReason({ busy: null, needsReload: true }), '上次操作结果未确认，请先点击“刷新状态”核对后再移除');
  assert.equal(nativeAccountRemoveDisabledReason({ busy: null, needsReload: false }), undefined);
});
