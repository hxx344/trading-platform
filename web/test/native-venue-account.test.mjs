import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NATIVE_ACCOUNT_VENUES, VENUE_ACCOUNT_SPECS, parseVenueAccountView, venueAccountSummary } from '../src/native-venue-account.ts';

const USER = `0x${'Ab'.repeat(20)}`, SIGNER = `0x${'cd'.repeat(20)}`, KEY = '11'.repeat(32);
const asterReady = { available: true, configured: true, status: 'ready', userMasked: '0xabab…abab', signerMasked: '0xcdcd…cdcd', savedAt: 1_796_700_000_000, credentialVersion: 2, error: '' };

test('Aster / Bitget 账户视图：只认打码标识与已知状态，读不懂就报错而不是猜', () => {
  assert.deepEqual(parseVenueAccountView('aster')(asterReady), {
    available: true, configured: true, status: 'ready',
    masked: [{ label: '交易账户', value: '0xabab…abab' }, { label: 'API 钱包', value: '0xcdcd…cdcd' }],
    savedAt: new Date(1_796_700_000_000).toISOString(), warnings: [], error: '', accountSync: null,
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
