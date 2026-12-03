import test from 'node:test';
import assert from 'node:assert/strict';
import { createPendingDexCommands, dexCommandStatusUrl } from '../src/varlighter/dex-trade-requests.ts';

test('刷新后只保留原编号和目标，阻止再发同一操作并允许独立减险', () => {
  const entries = new Map();
  const storage = () => ({ getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) });
  const first = '44111111-eeee-4333-9444-555555555555', next = '44111111-eeee-4333-9444-555555555556';
  const tab = createPendingDexCommands(storage, () => first);
  tab.begin('live-settings', { on: true, limits: { maxNotionalUsd: 200 } });
  assert.equal([...entries.values()][0].includes('maxNotionalUsd'), false);
  assert.equal(tab.getSnapshot()[0].sending, true);
  const reloaded = createPendingDexCommands(storage, () => next);
  assert.deepEqual(reloaded.getSnapshot(), [{ operation: 'live-settings', target: '', requestId: first, sending: false }]);
  assert.equal(dexCommandStatusUrl(reloaded.getSnapshot()[0]), `/api/trade-requests/v1/status?domain=dex&operation=live-settings&requestId=${first}`);
  assert.throws(() => reloaded.begin('live-settings', { on: true, limits: { maxNotionalUsd: 300 } }), new RegExp(first));
  assert.equal(reloaded.begin('live-settings', { on: false }).requestId, next);
  assert.equal(reloaded.clear(first), true);
  assert.deepEqual(reloaded.getSnapshot().map(item => item.requestId), [next]);
});

test('无法存储编号时拒绝发送，损坏的记录保留到用户核对', () => {
  const broken = createPendingDexCommands(() => ({ getItem: () => '{broken' }));
  assert.equal(broken.getSnapshot(), 'invalid');
  assert.throws(() => broken.begin('live-resume', {}), /尚未发送/);
  const writeFailed = createPendingDexCommands(() => ({ getItem: () => null, setItem: () => { throw new Error('disk'); } }));
  assert.throws(() => writeFailed.begin('scalp-resume', {}), /尚未发送/);
  assert.deepEqual(writeFailed.getSnapshot(), []);
});
