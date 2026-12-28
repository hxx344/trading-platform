import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { nativeCommandStore, nativePreview, nativeResolution } from '../src/native-spread/native-spread-requests.ts';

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
  assert.match(sent.requestId, /^exec-v1-[0-9a-f-]{36}$/);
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

test('分时平仓用原规则编号恢复，逐腿核对首批实际数量与只减仓标记', () => {
  const command = tab().mount().begin('auto', randomUUID(), null);
  const preview = openPreview(command.previewId, false);
  const native = preview.intent.native;
  native.action = 'close';
  native.quantity = '0.1';
  native.automation = { timed: { totalQuantity: '0.5', maxQuantity: '0.1', intervalSec: 3, spreadPercent: '-0.2' } };
  const [long, short] = preview.legs;
  Object.assign(long, { orderSide: 'sell', reduceOnly: true, quantity: '10', instrument: { contractSize: '0.01' } });
  Object.assign(short, { orderSide: 'buy', reduceOnly: true, quantity: '0.1' });
  const resolve = () => nativeResolution(command, { state: 'available', preview });
  assert.deepEqual(resolve().preview.intent.native, native);
  long.quantity = '10.000000000000000001';
  assert.throws(resolve, /首批合约数量/);
  long.quantity = '10';
  short.reduceOnly = false;
  assert.throws(resolve);
  short.reduceOnly = true;
  short.quantity = '0.5';
  assert.throws(resolve, /首批合约数量/);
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

test('恢复原生历史预览时保留原版 UUID，预览编号仍须为 UUID', () => {
  const page = tab(), store = page.mount();
  const created = store.begin('manual', randomUUID(), null);
  const [key] = page.data.keys();
  const historical = { ...created, requestId: randomUUID() };
  page.data.set(key, JSON.stringify(historical));
  assert.deepEqual(page.mount().read(), historical);
  page.data.set(key, JSON.stringify({ ...historical, previewId: created.requestId }));
  assert.equal(page.mount().read(), 'invalid');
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

test('加仓预览分别按面值核对真正原仓和本次两腿委托量', () => {
  const preview = openPreview(randomUUID(), false);
  preview.intent.native.increase = { baselineId: randomUUID(), held: '3' };
  Object.assign(preview.legs[0], { baseline: '30', quantity: '10', instrument: { contractSize: '0.1' } });
  preview.legs[1].baseline = '3';
  assert.equal(nativePreview(preview).intent.native.increase.held, '3');
  preview.legs[0].baseline = '3';
  assert.throws(() => nativePreview(preview), /原仓/);
  preview.legs[0].baseline = '30';
  preview.legs[1].quantity = '4';
  assert.throws(() => nativePreview(preview), /新增/);
});

test('分时加仓确认必须收到选定首腿的被动挂单证据和正确执行顺序', () => {
  const preview = openPreview(randomUUID(), false);
  Object.assign(preview.intent.native, { increase: { baselineId: randomUUID(), held: '3' }, firstLegMaker: true, makerLeadSide: 'short',
    automation: { timed: { totalQuantity: '2', maxQuantity: '1', intervalSec: 5, spreadPercent: '0', maxLegUsdt: '3000' } } });
  for (const leg of preview.legs) leg.baseline = '3';
  assert.throws(() => nativePreview(preview));
  preview.legs.reverse();
  assert.throws(() => nativePreview(preview));
  preview.legs[0].nativeLead = { tif: 'ioc' };
  assert.throws(() => nativePreview(preview));
  preview.legs[0].nativeLead = { tif: 'gtx' };
  assert.equal(nativePreview(preview).legs[0].venue, 'binance');
});
