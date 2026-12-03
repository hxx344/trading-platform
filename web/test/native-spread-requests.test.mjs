import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { nativeCommandStore, nativeResolution, nativeWriteRefused } from '../src/native-spread-requests.ts';

function tab() {
  const data = new Map();
  const storage = {
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
  return { data, storage, mount: () => nativeCommandStore('/', () => storage) };
}
function openPreview(id, auto) {
  const native = { symbol: 'ETHUSDT', longVenue: 'okx', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 10,
    ...(auto ? { automation: { openPercent: '1', closePercent: '0', maxLegUsdt: '1500', rounds: 2 } } : {}) };
  const leg = (venue, side) => ({ venue, side, symbol: native.symbol, orderSide: side === 'long' ? 'buy' : 'sell', quantity: '1', reduceOnly: false,
    accountId: '***1234', priceBound: '1000', instrument: { contractSize: '1' }, quote: { bid: '999', ask: '1000', receivedAt: Date.now() } });
  return { id, expiresAt: Date.now() + 30_000, notional: '1000', intent: { native }, legs: [leg('okx', 'long'), leg('binance', 'short')] };
}

for (const kind of ['manual', 'auto']) test(`${kind} 发送前保存身份，刷新或切换组合后先查原编号`, () => {
  const page = tab(), first = page.mount(), previewId = randomUUID();
  const sent = first.begin(kind, previewId, null);
  assert.deepEqual(JSON.parse([...page.data.values()][0]), { kind, previewId, requestId: sent.requestId });
  const reopened = page.mount(), pending = reopened.read();
  assert.deepEqual(pending, sent);
  assert.throws(() => reopened.begin(kind, randomUUID(), null));
  assert.throws(() => reopened.begin(kind, previewId, null));
  const preview = openPreview(previewId, kind === 'auto');
  assert.deepEqual(nativeResolution(pending, { state: 'available', preview }).preview.intent.native, preview.intent.native);
  if (kind === 'auto') {
    preview.intent.native.automation.openStrategy = 'sustained-30s';
    assert.equal(nativeResolution(pending, { state: 'available', preview }).preview.intent.native.automation.openStrategy, 'sustained-30s');
  }
  assert.deepEqual(reopened.begin(kind, previewId, pending), sent);
  assert.deepEqual(nativeResolution(pending, { state: 'unknown', preview }), { state: 'unknown' });
  const id = kind === 'auto' ? previewId : randomUUID();
  assert.deepEqual(nativeResolution(pending, { state: 'accepted', id }), { state: 'accepted', id });
  reopened.clear(pending);
  const next = reopened.begin(kind, randomUUID(), null);
  assert.notEqual(next.requestId, sent.requestId);
  assert.throws(() => first.clear(sent));
  assert.deepEqual(reopened.read(), next);
});

test('损坏记录须主动放弃，存储不可读或写入失败时阻止发送', () => {
  const page = tab(), store = page.mount();
  const pending = store.begin('manual', randomUUID(), null);
  const key = [...page.data.keys()][0];
  page.data.set(key, '{');
  assert.equal(store.read(), 'invalid');
  assert.throws(() => store.begin('manual', randomUUID(), null));
  assert.throws(() => store.clear(pending));
  store.clear('invalid');
  const restored = store.begin('manual', pending.previewId, pending);
  assert.deepEqual(restored, pending, '内存保留的原请求只能恢复原编号');
  store.clear(restored);
  page.storage.setItem = () => { throw Error('quota'); };
  assert.throws(() => store.begin('auto', randomUUID(), null), /尚未发送/);
  const unavailable = nativeCommandStore('/', () => { throw Error('denied'); });
  assert.equal(unavailable.read(), 'unavailable');
  assert.throws(() => unavailable.begin('manual', randomUUID(), null), /尚未发送/);
});

test('同会话的预览须匹配原编号、操作类型和两腿交易所，跨会话没有预览可恢复', () => {
  const command = { kind: 'auto', previewId: randomUUID(), requestId: randomUUID() };
  const preview = openPreview(command.previewId, true);
  for (const changed of [openPreview(randomUUID(), true), openPreview(command.previewId, false), { ...preview, legs: [...preview.legs].reverse() }]) {
    assert.throws(() => nativeResolution(command, { state: 'available', preview: changed }));
  }
  assert.throws(() => nativeResolution(command, { state: 'accepted', id: randomUUID() }));
  assert.throws(() => nativeResolution(command, { state: 'accepted' }));
  assert.deepEqual(nativeResolution(command, { state: 'unknown', preview }), { state: 'unknown' });
  assert.deepEqual(nativeResolution(command, { state: 'expired' }), { state: 'expired' });
});

test('明确拒绝结束首次请求，重试的拒绝、登录中断和无效应答继续核查', () => {
  const refusal = { status: 409, code: 'symbol_locked' };
  assert.equal(nativeWriteRefused(refusal, false), true);
  assert.equal(nativeWriteRefused(refusal, true), false);
  for (const cause of [Error('网络中断'), { status: 400 }, { status: 409, code: 'request_reused' }, { status: 401, code: 'session' }, { status: 503, code: 'control_unavailable' }]) {
    assert.equal(nativeWriteRefused(cause, false), false);
  }
});
