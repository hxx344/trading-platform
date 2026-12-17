import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acknowledgeTradeRequest, parsePendingTradeRequests, pendingTradeRequests, readTradeRequest,
  scopeLegacyCrossEx, sessionPending, submitDomainTrade,
} from '../src/domain-trade-requests.ts';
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

test('CrossEx 旧原号先阻断当前登录；换登录保留旧编号，不查、不重发、也不能误清', async t => {
  const f = fixture(t);
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const legacy = { operation: 'start', requestId: crypto.randomUUID() };
  sessionStorage.setItem(`tp:pending-trade:v1:${location.pathname}:crossex`, JSON.stringify([legacy]));
  const start = sessionScope => submitDomainTrade('crossex', 'start', f.send, {
    sessionScope, accepts: answer => answer?.ok,
  });
  for (const invalid of [undefined, '', 'secret']) await assert.rejects(start(invalid), /尚未核实/);
  assert.deepEqual(f.reads, []);
  await assert.rejects(start(a), new RegExp(legacy.requestId));
  scopeLegacyCrossEx(a);
  scopeLegacyCrossEx(b);
  assert.equal(f.posts.length, 0);
  assert.deepEqual(sessionPending('crossex', a), [{ ...legacy, sessionScope: a }]);
  assert.deepEqual(sessionPending('crossex', b), []);
  acknowledgeTradeRequest('crossex', legacy.requestId, b);
  f.setReply(() => Response.json({ ok: true }));
  assert.equal((await start(b)).state, 'submitted');
  assert.equal(f.posts.length, 1);
  assert.notEqual(f.posts[0].requestId, legacy.requestId);
  assert.equal(f.reads.length, 1);
  assert.deepEqual(f.pending('crossex'), [{ ...legacy, sessionScope: a }]);
  await assert.rejects(start(a), new RegExp(legacy.requestId));
  assert.equal(f.posts.length, 1);
});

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

test('已下线的 aster-gtx 域留在会话存储里的原号不读、不挡同页其他域的新请求', async t => {
  const f = fixture(t);
  const stale = crypto.randomUUID();
  sessionStorage.setItem(`tp:pending-trade:v1:${location.pathname}:aster-gtx`, JSON.stringify([{ operation: 'start', requestId: stale, previewId: 'p' }]));
  f.setReply(() => Response.json({ state: 'running' }));
  assert.deepEqual(await submitDomainTrade('cex-wick', 'start', f.send, { accepts: reply => reply?.state === 'running' }),
    { state: 'submitted', value: { state: 'running' } });
  assert.equal(f.posts.length, 1);
  assert.notEqual(f.posts[0].requestId, stale);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.pending('cex-wick'), []);
});

test('domain-trade-requests 的 readTradeRequest 沿用 12 秒超时并透传 AbortSignal', async t => {
  const requestId = crypto.randomUUID();
  t.mock.method(globalThis, 'fetch', (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }));
  t.mock.timers.enable({ apis: ['setTimeout'] });

  let settled = false;
  const timed = readTradeRequest('mev', 'live-stop', requestId).catch(error => { settled = true; throw error; });
  t.mock.timers.tick(11_999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(timed, { name: 'TimeoutError' });

  const controller = new AbortController();
  const aborted = readTradeRequest('mev', 'live-stop', requestId, controller.signal);
  controller.abort(new DOMException('stopped', 'AbortError'));
  await assert.rejects(aborted, { name: 'AbortError' });
});
