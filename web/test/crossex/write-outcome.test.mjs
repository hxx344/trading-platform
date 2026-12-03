import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelAccountReady, cancellationBlocked, currentCancelOrder, selectCancelOrder, UNSETTLED_ORDER_REASON } from '../../src/crossex/cancel-order.ts';
import { createPendingRequestStore, hasKnownLegacyConfirmation, readPendingRequest, readScopedRequestStatus, requestStorageKey } from '../../src/crossex/live-requests.ts';

const first = { id: '3300000000000000001', orderId: '3300000000000000001', exchange: 'okx', symbol: 'OKX_SWAP_SOL_USDT', side: 'BUY', quantity: '12.00', status: 'OPEN', canCancel: true, reduceOnly: false };
const second = { ...first, id: 'local-second', orderId: '3300000000000000002' };
const now = 17_000;
const live = {
  connection: { accountId: '100001', version: 'connection-1', configured: true, connected: true, status: 'connected', error: null, positionMode: 'DUAL', permissions: { read: 'verified', trade: 'unknown' } },
  account: { user_id: '100001', position_mode: 'DUAL', account_mode: 'CROSS_EXCHANGE' },
  asOf: now - 2_000, stale: false, partial: false, tradingAllowed: true, status: 'live', reasons: [], orders: [first, second],
};
const pending = (id, order) => ({ version: 1, contract: 1, kind: 'cancel', id, target: selectCancelOrder(live, order).target });
const firstPending = pending('request-first', first), secondPending = pending('request-second', second);
const legacy = { version: 1, kind: 'cancel', id: 'request-legacy', orderId: first.id };
const key = requestStorageKey('/#/crossex');

function memoryStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

test('independent original numbers survive reload and only the resolved record is removed', () => {
  const storage = memoryStorage(), store = createPendingRequestStore(storage, key);
  assert.equal(store.add({ ...firstPending, quantity: '12', target: { ...firstPending.target, apiSecret: 'unused' } }), true);
  assert.equal(store.add(secondPending), true);
  const reloaded = createPendingRequestStore(storage, key);
  assert.deepEqual(reloaded.read(), { requests: [firstPending, secondPending], readable: true, projectionPending: [] });
  assert.deepEqual(readPendingRequest(storage, key), { version: 1, contract: 1, kind: 'cancel', id: firstPending.id });
  assert.equal(reloaded.remove(firstPending), true);
  assert.deepEqual(store.read().requests, [secondPending]);
  assert.equal(readPendingRequest(storage, key).id, secondPending.id);
  assert.equal(reloaded.remove(firstPending), true);
  assert.equal(reloaded.remove(secondPending), true);
  assert.deepEqual(store.read().requests, []);
  assert.equal(storage.getItem(key), null);
});

test('legacy and earlier numbered singleton records remain independently queryable after upgrading', () => {
  for (const head of [legacy, { ...legacy, contract: 1 }]) {
    const storage = memoryStorage(), store = createPendingRequestStore(storage, key);
    storage.setItem(key, JSON.stringify(head));
    store.syncRollbackSlot();
    assert.equal(store.add(secondPending), true);
    if (head.contract === 1) {
      assert.deepEqual(readPendingRequest(storage, key), { version: 1, contract: 1, id: head.id, kind: head.kind });
      storage.removeItem(key);
    } else assert.deepEqual(JSON.parse(storage.getItem(key)), head);
    assert.deepEqual(store.read().requests, [head, secondPending]);
    assert.equal(store.remove(head), true);
    assert.deepEqual(store.read().requests, [secondPending]);
    assert.equal(readPendingRequest(storage, key).id, secondPending.id);
  }
});

test('a legacy confirmation can recover from a current execution matching the original account, connection and number', () => {
  const confirmation = { ...legacy, kind: 'confirm' };
  const execution = { id: 'execution-1', requestId: confirmation.id, accountUid: live.connection.accountId,
    connectionVersion: live.connection.version, state: 'completed', legs: [{ status: 'FILLED' }] };
  const account = { ...live, executions: [execution] };
  assert.equal(hasKnownLegacyConfirmation(confirmation, account, now), true);
  assert.equal(hasKnownLegacyConfirmation({ ...confirmation, contract: 1 }, account, now), false);
  assert.equal(hasKnownLegacyConfirmation(legacy, account, now), false);
  assert.equal(hasKnownLegacyConfirmation(confirmation, { ...account, stale: true }, now), false);
  for (const different of [
    { ...execution, id: confirmation.id, requestId: 'other-request' }, { ...execution, accountUid: 'different-uid' },
    { ...execution, connectionVersion: 'different-connection' }, { ...execution, legs: [{ status: 'UNKNOWN' }] },
    { ...execution, legs: [] }, { ...execution, state: 'reconciling' },
  ]) assert.equal(hasKnownLegacyConfirmation(confirmation, { ...account, executions: [different] }, now), false);
});

test('a blocked or corrupt journal cannot overwrite another original number', () => {
  const storage = memoryStorage(), store = createPendingRequestStore(storage, key);
  storage.setItem(key, JSON.stringify(legacy));
  storage.setItem(key + ':numbered', '{broken');
  assert.deepEqual(store.read(), { requests: [legacy], readable: false, projectionPending: [] });
  assert.equal(store.add(secondPending), false);
  assert.equal(storage.getItem(key + ':numbered'), '{broken');
  storage.removeItem(key + ':numbered');
  const failing = createPendingRequestStore({ ...storage, setItem() { throw new Error('quota'); } }, key);
  assert.equal(failing.add(secondPending), false);
  assert.deepEqual(store.read().requests, [legacy]);
  assert.equal(createPendingRequestStore(null, key).add(secondPending), false);
});

test('a projection left by a failed pre-submit write cannot invent a pending cancellation', () => {
  const contents = memoryStorage();
  let blocked = true;
  const storage = {
    ...contents,
    setItem(name, value) { if (blocked && name !== key) throw new Error('quota'); contents.setItem(name, value); },
    removeItem(name) { if (blocked) throw new Error('storage unavailable'); contents.removeItem(name); },
  };
  const store = createPendingRequestStore(storage, key);
  assert.equal(store.add(firstPending), false);
  assert.equal(readPendingRequest(storage, key).id, firstPending.id);
  assert.deepEqual(store.read(), { requests: [], readable: true, projectionPending: [] });
  blocked = false;
  assert.equal(store.add(secondPending), true);
  assert.deepEqual(store.read().requests, [secondPending]);
  assert.equal(readPendingRequest(storage, key).id, secondPending.id);
});

test('verified records on a readable side can be cleared without rewriting the damaged side', () => {
  const storage = memoryStorage(), store = createPendingRequestStore(storage, key);
  assert.equal(store.add(firstPending), true);
  assert.equal(store.add(secondPending), true);
  storage.setItem(key, '{broken');
  assert.equal(store.remove(firstPending), true);
  assert.deepEqual(store.read(), { requests: [secondPending], readable: false, projectionPending: [firstPending.id] });
  assert.equal(storage.getItem(key), '{broken');

  storage.setItem(key, JSON.stringify(legacy));
  storage.setItem(key + ':numbered', '{broken');
  assert.equal(store.remove(legacy), true);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(key + ':numbered'), '{broken');
});

test('a verified rollback projection and its numbered record can each settle while the other slot is unavailable', () => {
  const storage = memoryStorage(), store = createPendingRequestStore(storage, key);
  assert.equal(store.add(firstPending), true);
  storage.setItem(key + ':numbered', '{broken');
  assert.equal(store.read().requests[0].id, firstPending.id);
  assert.equal(store.remove(firstPending), true);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(key + ':numbered'), '{broken');

  storage.removeItem(key + ':numbered');
  assert.equal(store.add(firstPending), true);
  assert.equal(store.add(secondPending), true);
  const limited = createPendingRequestStore({ ...storage, setItem(name, value) {
    if (name === key) throw new Error('storage quota');
    storage.setItem(name, value);
  } }, key);
  assert.equal(limited.remove(firstPending), true);
  assert.equal(readPendingRequest(storage, key).id, firstPending.id);
  assert.deepEqual(limited.read().requests, [secondPending]);
});

test('a failed legacy projection can be retried after reload using the settled original number', () => {
  const contents = memoryStorage(), numberedKey = key + ':numbered';
  let failNextWrite = null;
  const storage = { ...contents, setItem(name, value) {
    if (name === failNextWrite) { failNextWrite = null; throw new Error('storage quota'); }
    contents.setItem(name, value);
  } };
  const store = createPendingRequestStore(storage, key);
  assert.equal(store.add(firstPending), true);
  assert.equal(store.add(secondPending), true);
  failNextWrite = key;
  assert.equal(store.remove(firstPending), true);
  assert.equal(readPendingRequest(storage, key).id, firstPending.id);
  assert.deepEqual(JSON.parse(storage.getItem(numberedKey)), [{ ...firstPending, settled: true }, secondPending]);

  const reloaded = createPendingRequestStore(storage, key);
  assert.deepEqual(reloaded.read().requests, [secondPending]);
  assert.deepEqual(reloaded.read().projectionPending, [firstPending.id]);
  failNextWrite = numberedKey;
  reloaded.syncRollbackSlot();
  assert.equal(readPendingRequest(storage, key).id, secondPending.id);
  assert.deepEqual(reloaded.read().projectionPending, [firstPending.id]);
  reloaded.syncRollbackSlot();
  assert.equal(readPendingRequest(storage, key).id, secondPending.id);
  assert.deepEqual(reloaded.read().projectionPending, []);
  assert.deepEqual(reloaded.read().requests, [secondPending]);
  assert.equal(reloaded.remove(secondPending), true);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(numberedKey), null);
});

test('failed settlement preserves a queryable original and later repair leaves a genuine legacy request intact', () => {
  const contents = memoryStorage(), numberedKey = key + ':numbered';
  let block = null;
  const storage = { ...contents, setItem(name, value) {
    if (name === block) throw new Error('storage unavailable');
    contents.setItem(name, value);
  } };
  const store = createPendingRequestStore(storage, key);
  assert.equal(store.add(firstPending), true);
  assert.equal(store.add(secondPending), true);
  block = numberedKey;
  assert.equal(store.remove(firstPending), false);
  assert.deepEqual(store.read().requests, [firstPending, secondPending]);
  assert.equal(readPendingRequest(storage, key).id, firstPending.id);

  block = key;
  assert.equal(store.remove(firstPending), true);
  const legacyRaw = JSON.stringify({ ...legacy, id: firstPending.id }, null, 2);
  contents.setItem(key, legacyRaw);
  block = null;
  store.syncRollbackSlot();
  assert.equal(storage.getItem(key), legacyRaw);
  assert.deepEqual(store.read().requests, [JSON.parse(legacyRaw), secondPending]);
  assert.equal(store.remove(secondPending), true);
  assert.equal(storage.getItem(key), legacyRaw);
  assert.equal(storage.getItem(numberedKey), null);
});

test('a pending cancellation follows the actual order across local aliases and scopes', () => {
  const tracked = { ...first, id: 'new-local-alias' };
  const current = { ...live, orders: [tracked, second] };
  assert.equal(cancellationBlocked([firstPending], current, selectCancelOrder(current, tracked).target), true);
  assert.equal(cancellationBlocked([firstPending], current, secondPending.target), false);
  assert.equal(cancellationBlocked([firstPending], current, { ...firstPending.target, accountId: 'different-uid' }), false);
  assert.equal(cancellationBlocked([firstPending], current, { ...firstPending.target, exchange: 'bybit' }), false);
  assert.equal(cancellationBlocked([{ ...firstPending, kind: 'confirm' }], current, firstPending.target), false);
  assert.equal(cancellationBlocked([legacy], current, secondPending.target), false);
  assert.equal(cancellationBlocked([legacy], { ...current, orders: [second] }, secondPending.target), true);
  assert.equal(cancellationBlocked([legacy], { ...current, orders: [first, tracked, second] }, secondPending.target), true);
});

test('only the isolated unknown-order reason permits a cancel in a partial account view', () => {
  const partial = { ...live, partial: true, tradingAllowed: false, status: 'partial', reasons: [UNSETTLED_ORDER_REASON] };
  assert.equal(cancelAccountReady(live, now), true);
  assert.equal(cancelAccountReady(partial, now), true);
  for (const view of [
    { ...partial, reasons: [...partial.reasons, '本实例未持有执行锁'] },
    { ...partial, reasons: ['读取挂单失败'] },
    { ...partial, connection: { ...live.connection, status: 'error', error: '读取挂单失败' } },
    { ...partial, connection: { ...live.connection, permissions: { read: 'verified', trade: 'denied' } } },
    { ...partial, account: { ...live.account, user_id: 'another-uid' } },
    { ...partial, account: { ...live.account, account_mode: 'unknown' } },
    { ...partial, stale: true }, { ...partial, asOf: now - 15_001 }, { ...partial, asOf: now + 1_001 },
  ]) assert.equal(cancelAccountReady(view, now), false);
});

test('the selected account, connection and order authorization are checked against the current row', () => {
  const selected = selectCancelOrder(live, first);
  const tracked = { ...first, id: 'new-local-alias', quantity: '12', status: 'PARTIALLY_FILLED', filledQuantity: '4' };
  assert.equal(currentCancelOrder({ ...live, orders: [tracked, second] }, selected)?.id, tracked.id);
  for (const current of [
    { ...live, connection: { ...live.connection, accountId: 'different-uid' } },
    { ...live, connection: { ...live.connection, version: 'new-connection' } },
    { ...live, orders: [second] },
    { ...live, orders: [first, tracked] },
    { ...live, orders: [tracked, { ...second, text: tracked.id }] },
    { ...live, orders: [{ ...tracked, symbol: 'OKX_SWAP_XRP_USDT' }] },
    { ...live, orders: [{ ...tracked, quantity: '13' }] },
    { ...live, orders: [{ ...tracked, side: 'SELL' }] },
    { ...live, orders: [{ ...tracked, status: 'CANCEL_PENDING' }] },
    { ...live, orders: [{ ...tracked, canCancel: false }] },
  ]) assert.equal(currentCancelOrder(current, selected), null);
});

test('a numbered cancel needs a matching original receipt and verified business outcome', async t => {
  const accepted = { version: 1, domain: 'crossex', operation: 'cancel', requestId: firstPending.id, state: 'accepted',
    receipt: { acceptedAt: 123, reference: { kind: 'crossex-order', id: 'tracked-first' } }, result: { state: 'available', value: { status: 'CANCELLED' } } };
  let answer = Response.json(accepted);
  t.mock.method(globalThis, 'fetch', async (path, init) => {
    assert.equal(path, '/api/trade-requests/v1/status?domain=crossex&operation=cancel&requestId=' + firstPending.id);
    assert.equal(init.method ?? 'GET', 'GET');
    return answer;
  });
  assert.deepEqual(await readScopedRequestStatus(firstPending), { resolved: true, notSubmitted: false, orderId: 'tracked-first' });
  for (const reply of [
    { state: 'completed' }, { ...accepted, requestId: secondPending.id }, { ...accepted, operation: 'confirm' },
    { ...accepted, receipt: { ...accepted.receipt, reference: { kind: 'crossex-execution', id: 'tracked-first' } } },
    { ...accepted, result: { state: 'available', value: { status: 'CANCEL_PENDING' } } },
  ]) {
    answer = Response.json(reply);
    assert.equal((await readScopedRequestStatus(firstPending)).resolved, false);
  }
  for (const invalid of [new Response(null, { status: 204 }), new Response('invalid JSON'), Response.json(accepted, { status: 409 })]) {
    answer = invalid;
    await assert.rejects(readScopedRequestStatus(firstPending));
  }
});
