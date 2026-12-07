import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePendingTradeRequests, pendingTradeRequests, submitDomainTrade } from '../src/domain-trade-requests.ts';
import { api } from '../src/api.ts';

function fixture(t) {
  const values = new Map();
  const posts = [], reads = [];
  let reply = () => new Response(null, { status: 204 });
  let resolution = () => ({ state: 'unknown' });
  let statusCode = 200;
  let blocked = false;
  const storage = () => { if (blocked) throw new Error('storage denied'); return values; };
  t.mock.method(globalThis, 'fetch', async (path, request) => {
    if (request.method === 'POST') {
      posts.push(JSON.parse(request.body));
      return reply();
    }
    const params = Object.fromEntries(new URL(path, 'http://test.invalid').searchParams);
    reads.push(params);
    return Response.json({ version: 1, ...params, ...resolution(params) }, { status: statusCode });
  });
  const keys = ['location', 'sessionStorage'];
  const originals = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperties(globalThis, {
    location: { configurable: true, value: { pathname: '/' + crypto.randomUUID() } },
    sessionStorage: { configurable: true, value: {
      getItem: key => storage().get(key) ?? null,
      setItem: (key, value) => storage().set(key, value),
      removeItem: key => storage().delete(key),
    } },
  });
  t.after(() => keys.forEach((key, index) => {
    if (originals[index]) Object.defineProperty(globalThis, key, originals[index]);
    else delete globalThis[key];
  }));
  return {
    posts, reads, send: requestId => api('/api/trade-requests/v1/write/test', { body: { requestId } }),
    setReply: fn => { reply = fn; },
    setResolution: fn => { resolution = fn; },
    setStatusCode: code => { statusCode = code; },
    blockStorage: () => { blocked = true; },
    clearStorage: () => values.clear(),
    pending: domain => parsePendingTradeRequests(pendingTradeRequests(domain)),
  };
}

test('有范围的停发收到空应答后保留原号，再次停发需读同一目标并明确确认', async t => {
  const f = fixture(t), steps = [];
  const request = () => submitDomainTrade('mev', 'live-stop', f.send, {
    accepts: answer => answer?.mode === 'observe',
    stop: { target: 'live-generation-1', visible: () => true,
      current: async () => { steps.push('read same target'); return true; },
      confirm: async id => { steps.push(id); return true; } },
  });
  await assert.rejects(request(), /仍在核对原请求/);
  const old = f.posts[0].requestId;
  assert.deepEqual(steps, []);
  assert.deepEqual(f.pending('mev').map(item => item.requestId), [old]);
  assert.equal(f.reads[0].requestId, old);
  f.setReply(() => Response.json({ mode: 'observe' }));
  assert.equal((await request()).state, 'submitted');
  assert.deepEqual(steps, ['read same target', old, 'read same target']);
  assert.equal(f.posts.length, 2);
  assert.notEqual(f.posts[1].requestId, old);
  assert.deepEqual(f.pending('mev'), [{ operation: 'live-stop', requestId: old, stopTarget: 'live-generation-1', retained: true }]);
});

test('原回执 503 时只允许核对当前仍可停的目标后明确再次停发', async t => {
  const f = fixture(t);
  f.setStatusCode(503);
  let running = true, confirmed = false;
  const confirmations = [];
  const stop = () => submitDomainTrade('options', 'task-stop', f.send, {
    accepts: reply => reply?.phase === 'stopped',
    stop: { target: 'session-1', visible: () => true, current: async () => running,
      confirm: async id => { confirmations.push(id); return confirmed; } },
  });
  await assert.rejects(stop(), /仍在核对原请求/);
  const old = f.posts[0].requestId;
  running = false;
  await assert.rejects(stop(), /停发目标已变化/);
  assert.deepEqual(confirmations, []);
  running = true;
  assert.deepEqual(await stop(), { state: 'cancelled' });
  assert.equal(f.posts.length, 1);
  confirmed = true;
  f.setReply(() => Response.json({ phase: 'stopped' }));
  assert.equal((await stop()).state, 'submitted');
  assert.deepEqual(confirmations, [old, old]);
  assert.equal(f.posts.length, 2);
  assert.notEqual(f.posts[1].requestId, old);
  assert.deepEqual(f.pending('options').map(item => item.requestId), [old]);
});

test('残缺 JSON 只凭匹配域、操作和原号的权威答复确认受理', async t => {
  const f = fixture(t);
  f.setReply(() => Response.json({ taskId: 'task' }));
  const receipt = { state: 'accepted', receipt: { acceptedAt: 1, reference: { kind: 'options-task', id: 'task' } },
    result: { state: 'unavailable' } };
  f.setResolution(() => ({ ...receipt, operation: 'task-stop' }));
  const start = () => submitDomainTrade('options', 'task-start', f.send, { accepts: reply => reply?.status === 'confirmed' });
  await assert.rejects(start(), /仍在核对原请求/);
  const old = f.posts[0].requestId;
  assert.equal(f.pending('options')[0].requestId, old);
  f.setResolution(() => receipt);
  assert.deepEqual(await start(), { state: 'recovered', requestId: old });
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.pending('options'), []);
});

test('当前页的会话存储被清空后仍核对已知原号，未知增险请求不重发', async t => {
  const f = fixture(t);
  const start = () => submitDomainTrade('options', 'task-start', f.send, { accepts: () => false });
  await assert.rejects(start(), /仍在核对原请求/);
  const old = f.posts[0].requestId;
  f.clearStorage();
  await assert.rejects(start(), new RegExp(old));
  assert.equal(f.posts.length, 1);
  assert.equal(f.reads.at(-1).requestId, old);
  assert.deepEqual(f.pending('options'), [{ operation: 'task-start', requestId: old, volatile: true }]);
});

test('存储封锁时只允许有范围的减险操作，确认期间目标变化时不再发送', async t => {
  const f = fixture(t);
  f.blockStorage();
  let current = true;
  const stop = () => submitDomainTrade('options', 'rfq-cancel', f.send, {
    accepts: reply => reply?.status === 'Canceled',
    stop: { target: 'rfq-1', visible: () => false, current: async () => current, checkFirst: true, confirmFirst: true,
      confirm: async () => { current = false; return true; } },
  });
  await assert.rejects(stop(), /停发目标已变化/);
  assert.equal(f.posts.length, 0);
  current = true;
  await assert.rejects(submitDomainTrade('options', 'rfq-cancel', f.send, {
    accepts: () => false,
    stop: { target: 'rfq-1', visible: () => false, current: async () => current, checkFirst: true, confirmFirst: true, confirm: async () => true },
  }), /仍在核对原请求/);
  assert.equal(f.pending('options')[0].volatile, true);
  await assert.rejects(submitDomainTrade('options', 'rfq-execute', f.send, { accepts: () => true }), /无法读取原请求编号/);
  assert.equal(f.posts.length, 1);
});

test('GTX 未决编号保留，新预览必须不同、当前目标经重新核对并确认', async t => {
  const f = fixture(t), confirmed = [];
  const open = (id, current = true) => submitDomainTrade('aster-gtx', 'start', f.send, {
    accepts: reply => reply?.task === 'started',
    preview: { id, current: async () => current, confirm: async old => { confirmed.push(old); return true; } },
  });
  await assert.rejects(open('expired'), /仍在核对原请求/);
  const old = f.posts[0].requestId;
  await assert.rejects(open('expired'), /仍在核对原请求/);
  f.setStatusCode(503);
  await assert.rejects(open('fresh'), /仍在核对原请求/);
  f.setStatusCode(200);
  await assert.rejects(open('changed', false), /配对状态已变化/);
  assert.deepEqual(confirmed, [undefined]);
  f.setReply(() => Response.json({ task: 'started' }));
  assert.deepEqual(await open('fresh'), { state: 'submitted', value: { task: 'started' } });
  assert.deepEqual(confirmed, [undefined, old]);
  assert.equal(f.posts.length, 2);
  assert.notEqual(f.posts[1].requestId, old);
  assert.equal(f.pending('aster-gtx')[0].requestId, old);
  await assert.rejects(open('expired'), new RegExp(old));
  assert.equal(f.posts.length, 2);
});
