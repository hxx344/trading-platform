import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClearQuotaBody,
  buildModuleQuotaBody,
  buildScopeQuotaBody,
  clearQuotaConfirmText,
  isQuotaModule,
  parseL205Panel,
  parseNotionalInput,
  parseQuotaRows,
  quotaScopeText,
  quotaUsageLevel,
  quotaUsageText,
} from '../src/overview/l205-quota-form.ts';

const row = {
  scopeId: 'module_account:options:acct-abc123', scopeKind: 'module_account', module: 'options', venue: 'bybit',
  accountMasked: 'bybit:mainnet:***6666', accountRef: 'acct-abc123', maxNotionalUsd: 25_000, usedNotionalUsd: 21_000,
  remainingNotionalUsd: 4_000, activeReservations: 1, updatedAt: 1,
};

test('请求体：按策略用 module，已有项只用 scopeId，清除传 null', () => {
  assert.deepEqual(buildModuleQuotaBody('exdiv-arb', 50_000), { module: 'exdiv-arb', maxNotionalUsd: 50_000 });
  assert.deepEqual(buildScopeQuotaBody(row.scopeId, 30_000), { scopeId: row.scopeId, maxNotionalUsd: 30_000 });
  assert.deepEqual(buildClearQuotaBody(row.scopeId), { scopeId: row.scopeId, maxNotionalUsd: null });
  assert.equal(isQuotaModule('hynix'), true);
  assert.equal(isQuotaModule('cex-wick'), false);
  assert.equal(isQuotaModule('*'), false);
});

test('名义上限输入：大于 0、不超过 10 亿、最多两位小数', () => {
  assert.deepEqual(parseNotionalInput('50,000'), { ok: true, value: 50_000 });
  assert.equal(parseNotionalInput('0').ok, false);
  assert.equal(parseNotionalInput('1000000000.01').ok, false);
  assert.deepEqual(parseNotionalInput('1000000000'), { ok: true, value: 1_000_000_000 });
  assert.equal(parseNotionalInput('abc').ok, false);
  assert.equal(parseNotionalInput('').ok, false);
});

test('快照校验：不合契约的额度行跳过，账户只显示脱敏标识', () => {
  const rows = parseQuotaRows([row, { venue: 'binance' }, { scopeId: 'x', scopeKind: 'other', maxNotionalUsd: 1 }]);
  assert.equal(rows.length, 1);
  assert.equal(quotaScopeText(rows[0]), '期权 · bybit:mainnet:***6666');
  assert.equal(quotaScopeText({ scopeKind: 'module', module: 'exdiv-arb', venue: '*', accountMasked: '*' }), '除息套利');
  assert.equal(quotaUsageText(rows[0]), '$21,000 / $25,000');
  assert.equal(quotaUsageLevel(rows[0]), 'warn');
  assert.equal(quotaUsageLevel({ usedNotionalUsd: 30, maxNotionalUsd: 30 }), 'danger');
  assert.equal(quotaUsageLevel({ usedNotionalUsd: null, maxNotionalUsd: 30 }), 'warn');
  const panel = parseL205Panel({ failClosed: false, storeAvailable: false, storeError: 'disk', providers: [], claims: [], conflicts: [], quotas: [row] });
  assert.equal(panel.storeAvailable, false);
  assert.equal(panel.quotas.length, 1);
  assert.equal(panel.summary?.quotaCount, 1);
  assert.equal(parseL205Panel({ foo: 1 }).summary, null);
});

test('清除确认写明清除后该范围不再限额', () => {
  assert.match(clearQuotaConfirmText(row), /清除后该范围不再限额/);
  assert.match(clearQuotaConfirmText(row), /\$25,000/);
});
