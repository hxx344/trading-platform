import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HL_EXPIRY_WARNING_MS, NATIVE_HL_ACCOUNT_ENDPOINT, NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT, buildHlAccountBody, hlAccountSummary, hlExpiryNote, parseHlAccountView,
} from '../src/native-spread/native-hyperliquid.ts';

const ADDRESS = `0x${'Ab'.repeat(20)}`, KEY = '11'.repeat(32);
const ready = {
  available: true, configured: true, status: 'ready', addressMasked: '0xabab…abab', masterMasked: null, agentMasked: '0x19e7…0bd3',
  validUntil: '2027-03-01T00:00:00.000Z', updatedAt: '2026-12-07T03:00:00.000Z', credentialVersion: 3, error: '',
};

test('Hyperliquid 账户视图：只认打码地址与已知状态，读不懂就报错而不是猜', () => {
  assert.deepEqual(parseHlAccountView(ready), {
    available: true, configured: true, status: 'ready', addressMasked: '0xabab…abab', masterMasked: null, agentMasked: '0x19e7…0bd3',
    validUntil: '2027-03-01T00:00:00.000Z', updatedAt: '2026-12-07T03:00:00.000Z', error: '', accountSync: null,
  });
  // 完整地址、私钥样的文本不会被带进页面状态。
  const leaky = parseHlAccountView({ ...ready, addressMasked: ADDRESS, agentMasked: `0x${KEY}`, privateKey: KEY, validUntil: 'soon', accountSync: 'retrying', error: 'x'.repeat(500) });
  assert.deepEqual([leaky.addressMasked, leaky.agentMasked, leaky.validUntil, leaky.accountSync, leaky.error.length], [null, null, null, 'retrying', 300]);
  assert.equal('privateKey' in leaky, false);
  assert.equal(parseHlAccountView({ available: true, configured: false, status: 'missing' }).configured, false);
  for (const bad of [null, [], 'x', {}, { ...ready, status: 'active' }, { ...ready, configured: false }, { ...ready, status: 'missing' }, { ...ready, available: 'yes' }]) {
    assert.throws(() => parseHlAccountView(bad), /Hyperliquid 账户状态/);
  }
  assert.equal(NATIVE_HL_ACCOUNT_ENDPOINT, '/api/native-spread/hl-account');
  assert.equal(NATIVE_HL_ACCOUNT_REMOVE_ENDPOINT, '/api/native-spread/hl-account/remove');
});

test('Hyperliquid 账户表单：保存前检查地址与私钥格式，子账户才带主账户', () => {
  assert.deepEqual(buildHlAccountBody(` ${ADDRESS} `, ` 0x${KEY} `, ''), { ok: true, body: { address: ADDRESS, privateKey: `0x${KEY}` } });
  assert.deepEqual(buildHlAccountBody(ADDRESS, KEY, `0x${'cd'.repeat(20)}`), { ok: true, body: { address: ADDRESS, privateKey: KEY, master: `0x${'cd'.repeat(20)}` } });
  const field = (address, key, master) => { const result = buildHlAccountBody(address, key, master); return result.ok ? 'ok' : result.field; };
  assert.equal(field('0x1234', KEY, ''), 'address');
  assert.equal(field('', KEY, ''), 'address');
  assert.equal(field(ADDRESS, ADDRESS, ''), 'privateKey');
  assert.equal(field(ADDRESS, 'zz'.repeat(32), ''), 'privateKey');
  assert.equal(field(ADDRESS, KEY.slice(2), ''), 'privateKey');
  assert.equal(field(ADDRESS, KEY, 'not-an-address'), 'master');
  assert.equal(field(ADDRESS, KEY, ADDRESS.toLowerCase()), 'master');
  // 提示里不回显填入的私钥。
  const refused = buildHlAccountBody(ADDRESS, `${KEY}ff`, '');
  assert.equal(refused.ok, false);
  assert.equal(JSON.stringify(refused).includes(KEY), false);
});

test('Hyperliquid 账户提示：到期前 7 天内提醒，摘要显示状态、打码账户与待同步', () => {
  const now = Date.parse('2026-12-07T00:00:00.000Z');
  const at = ms => ({ status: 'ready', validUntil: new Date(now + ms).toISOString() });
  assert.equal(hlExpiryNote(at(HL_EXPIRY_WARNING_MS), now), null);
  assert.match(hlExpiryNote(at(HL_EXPIRY_WARNING_MS - 1), now), /6 天后到期/);
  assert.match(hlExpiryNote(at(86_400_000 - 1), now), /1 天内到期/);
  assert.match(hlExpiryNote(at(-5), now), /1 天内到期/);
  assert.equal(hlExpiryNote({ status: 'expired', validUntil: new Date(now - 5).toISOString() }, now), null, '已过期由状态本身提示');
  assert.equal(hlExpiryNote({ status: 'ready', validUntil: null }, now), null);

  assert.equal(hlAccountSummary(null, false), '读取账户状态中…');
  assert.equal(hlAccountSummary(null, true), '账户状态读取失败');
  assert.equal(hlAccountSummary(parseHlAccountView(ready), false), '已配置 · 账户 0xabab…abab');
  assert.equal(hlAccountSummary(parseHlAccountView({ ...ready, accountSync: 'failed' }), false), '已配置 · 账户 0xabab…abab · 执行账户待同步');
  assert.equal(hlAccountSummary(parseHlAccountView({ available: true, configured: false, status: 'missing' }), true), '未配置');
  assert.equal(hlAccountSummary(parseHlAccountView({ ...ready, status: 'expired' }), false), 'API 钱包授权已过期 · 账户 0xabab…abab');
});
