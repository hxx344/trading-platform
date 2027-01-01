import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apyxTradeRequests } from '../../src/apyx/http.ts';
import { crossExTradeRequests } from '../../src/crossex/module.ts';
import { exdivArbTradeRequests } from '../../src/exdiv-arb/http.ts';
import { mevTradeRequests } from '../../src/mev/http.ts';
import { optionsTradeRequests } from '../../src/options/module-http.ts';
import {
  acknowledgeTradeRequest, DomainTradeRejectedError, parsePendingTradeRequests, pendingTradeRequests, readTradeRequest,
  scopeLegacyCrossEx, sessionPending, submitDomainTrade,
} from '../src/domain-trade-requests.ts';
import { api, ApiError } from '../src/api.ts';
import { DOMAIN_OPERATION_LABELS, domainOperationLabel } from '../src/shared/pending-trade-labels.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../src/shared/step-up-client.ts';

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
  assert.deepEqual(await submitDomainTrade('apyx', 'start', f.send, { accepts: reply => reply?.state === 'running' }),
    { state: 'submitted', value: { state: 'running' } });
  assert.equal(f.posts.length, 1);
  assert.notEqual(f.posts[0].requestId, stale);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.pending('apyx'), []);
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

test('P1-1：Step-Up 取消与前置 401/403 拒绝立即释放槽位并原样透传错误，502 与网络错误仍保留原号核对', async t => {
  const f = fixture(t);
  const preDispatchErrors = [
    new StepUpCancelledError('已取消二次校验'),
    new ApiError('会话已过期', 401, 'unauthorized'),
    new ApiError('需要二次校验', 403, 'step_up_required'),
    new ApiError('缺少防跨站请求头', 403, 'csrf'),
    new ApiError('只读令牌无权操作', 403, 'read_only'),
  ];

  for (const err of preDispatchErrors) {
    await assert.rejects(
      submitDomainTrade('options', 'task-start', async () => { throw err; }, { accepts: () => true }),
      caught => caught === err,
    );
    assert.deepEqual(f.pending('options'), [], `前置拒绝不应残留槽位: ${err.message}`);
    assert.equal(f.reads.length, 0, '前置拒绝不应发起状态反查');
  }

  // 槽位已解锁，随后一次正常提交可直接派发成功
  f.setReply(() => Response.json({ status: 'confirmed' }));
  const ok = await submitDomainTrade('options', 'task-start', f.send, { accepts: reply => reply?.status === 'confirmed' });
  assert.equal(ok.state, 'submitted');
  assert.equal(f.posts.length, 1);

  // 非前置错误（502 / 业务 403）必须保留待核槽位
  await assert.rejects(
    submitDomainTrade('apyx', 'unwind', async () => { throw new ApiError('上游网关错误', 502, 'bad_gateway'); }, { accepts: () => true }),
    /仍在核对原请求/,
  );
  assert.equal(f.pending('apyx').length, 1);
  assert.equal(f.reads.length, 1);
});

test('P2-1：权威 rejected 回执保留 4xx ApiError 业务原因，CrossEx 非 ApiError 包装仍保持原精确文案', async t => {
  const f = fixture(t);
  f.setResolution(() => ({ state: 'rejected', code: 'precondition_failed' }));

  // 4xx ApiError：保留真实业务原因与结构化字段
  await assert.rejects(
    submitDomainTrade('exdiv-arb', 'open', async () => {
      throw new ApiError('可用保证金不足，需 500 USDT', 409, 'insufficient_margin');
    }, { accepts: () => true }),
    error => error instanceof DomainTradeRejectedError
      && error.status === 409
      && error.code === 'insufficient_margin'
      && error.rejectionCode === 'precondition_failed'
      && error.detail === '可用保证金不足，需 500 USDT'
      && /可用保证金不足，需 500 USDT/.test(error.message),
  );
  assert.deepEqual(f.pending('exdiv-arb'), []);

  // CrossEx 包装为普通 Error 时保留精确基础文案，兼容 confirmedRefusal 契约
  const scope = 'c'.repeat(64);
  let capturedId = '';
  await assert.rejects(
    submitDomainTrade('crossex', 'start', async requestId => {
      capturedId = requestId;
      throw new Error('等待核对原请求');
    }, { sessionScope: scope, accepts: () => true }),
    error => error instanceof DomainTradeRejectedError
      && error.detail === undefined
      && error.message === `原请求 ${capturedId} 已被拒绝，未派发。`,
  );
  assert.deepEqual(f.pending('crossex'), []);
});

test('P2-3：按域隔离操作名称覆盖全部 5 域后端 TradeRequestStatusReader.operations，杜绝跨领域键名串用', () => {
  const readers = {
    crossex: crossExTradeRequests(undefined),
    'exdiv-arb': exdivArbTradeRequests(undefined),
    apyx: apyxTradeRequests(undefined, undefined),
    options: optionsTradeRequests(undefined),
    mev: mevTradeRequests(undefined),
  };
  for (const [domain, reader] of Object.entries(readers)) {
    const map = DOMAIN_OPERATION_LABELS[domain];
    assert.ok(map, `缺少域 ${domain} 的操作映射`);
    for (const op of reader.operations) {
      assert.ok(op in map, `${domain} 缺少后端声明的操作映射：${op}`);
      assert.notEqual(domainOperationLabel(domain, op), op, `${domain}:${op} 不应裸露英文键名`);
    }
  }
  assert.equal(domainOperationLabel('crossex', 'rebalance'), 'CrossEx 比例调仓');
  assert.equal(domainOperationLabel('exdiv-arb', 'rebalance'), 'EWY 单腿调仓');
  assert.notEqual(domainOperationLabel('crossex', 'rebalance'), domainOperationLabel('exdiv-arb', 'rebalance'));
  assert.equal(domainOperationLabel('crossex', 'rebalance-config'), '自动调仓设置');
  assert.equal(domainOperationLabel('apyx', 'kyber-cancel-orders'), 'Kyber 批量撤单');
  assert.equal(domainOperationLabel('apyx', 'kyber-advance-nonce'), 'Kyber 推进 Nonce 作废');
});

test('#85 P1-4 & #90 P0-2：exdiv-arb settings 遇 StepUpCancelledError / StepUpUnavailableError 立即释放槽位并可重试', async t => {
  const f = fixture(t);
  let statusChecks = 0;
  f.setResolution(() => { statusChecks++; return { state: 'unknown' }; });

  for (const err of [
    new StepUpCancelledError('已取消二次校验'),
    new StepUpUnavailableError('二次校验弹窗渲染异常'),
  ]) {
    await assert.rejects(
      submitDomainTrade('exdiv-arb', 'settings', async () => { throw err; }, { accepts: () => true }),
      caught => caught === err,
    );
    assert.deepEqual(f.pending('exdiv-arb'), [], '前置拒绝不得锁住 exdiv-arb settings 槽位');
  }
  assert.equal(statusChecks, 0);

  const ok = await submitDomainTrade('exdiv-arb', 'settings', async () => ({ revision: 2 }), {
    accepts: r => typeof r?.revision === 'number',
  });
  assert.equal(ok.state, 'submitted');
  assert.deepEqual(f.pending('exdiv-arb'), []);
});

test('期权、MEV、Apyx、除息的未知回执按登录和目标隔离，迟到确认不误删其他会话', async t => {
  const f = fixture(t);
  f.setReply(() => Response.json({}, { status: 502 }));
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  for (const [domain, operation] of [['options', 'task-start'], ['apyx', 'dismiss'], ['exdiv-arb', 'reconcile'], ['mev', 'deploy']]) {
    const start = (sessionScope, targetKey) => submitDomainTrade(domain, operation, f.send, {
      sessionScope, targetKey, accepts: () => false,
    });
    const n = f.posts.length;
    await assert.rejects(start(a, 'first'), /仍在核对/);
    const original = f.posts.at(-1).requestId;
    assert.deepEqual(sessionPending(domain, b), []);
    const reads = f.reads.length;
    await assert.rejects(start(b, 'first'), /仍在核对/);
    const other = f.posts.at(-1).requestId;
    assert.notEqual(other, original);
    await assert.rejects(start(b, 'first'), new RegExp(other));
    assert.deepEqual(f.reads.slice(reads).map(x => x.requestId), [other, other]);
    await assert.rejects(start(a, 'second'), /仍在核对/);
    assert.equal(f.posts.length - n, 3);
    acknowledgeTradeRequest(domain, original, b);
    assert.deepEqual(sessionPending(domain, a).map(x => x.requestId), [original, f.posts.at(-1).requestId]);
    await assert.rejects(start(a, 'first'), new RegExp(original));
    acknowledgeTradeRequest(domain, original, a);
    assert.deepEqual(sessionPending(domain, b).map(x => x.requestId), [other]);
    assert.equal(f.posts.length - n, 3);
  }
});

test('STRC 人工再查限同登录同原号同证据，授权中断仍留号，其他请求不重发', async t => {
  const f = fixture(t);
  for (const operation of ['review-strc', 'fl-review-strc', 'start']) {
    const opts = { sessionScope: '1'.repeat(64), targetKey: 'position/client', reviewEvidence: '2'.repeat(64), accepts: r => r?.ok };
    f.setReply(() => new Response(null, { status: 204 }));
    await assert.rejects(submitDomainTrade('apyx', operation, f.send, opts), /仍在核对/);
    const original = f.posts.at(-1).requestId;
    const count = f.posts.length;
    await assert.rejects(submitDomainTrade('apyx', operation, f.send, { ...opts, reviewEvidence: '3'.repeat(64) }), /仍在核对/);
    f.setStatusCode(503);
    await assert.rejects(submitDomainTrade('apyx', operation, f.send, opts), /仍在核对/);
    f.setStatusCode(200);
    assert.equal(f.posts.length, count);
    if (operation === 'start') {
      await assert.rejects(submitDomainTrade('apyx', operation, f.send, opts), /仍在核对/);
      assert.equal(f.posts.length, count);
      continue;
    }
    await assert.rejects(submitDomainTrade('apyx', operation, () => { throw new StepUpCancelledError(); }, opts), StepUpCancelledError);
    assert.equal(f.pending('apyx').at(-1).requestId, original);
    f.setReply(() => Response.json({ ok: true }));
    assert.equal((await submitDomainTrade('apyx', operation, f.send, opts)).state, 'submitted');
    assert.equal(f.posts.at(-1).requestId, original);
    assert.equal(f.pending('apyx').length, 0);
  }
});

test('STRC 首读留证后回执前重启，同登录可按新证据核对，旧复核号原样保留', async t => {
  const f = fixture(t), sessionScope = 'a'.repeat(64);
  const opts = (evidence, action) => ({
    sessionScope, reviewEvidence: evidence,
    targetKey: JSON.stringify(['position', 'client', action, evidence]),
    accepts: answer => answer.ok === true,
  });
  for (const op of ['review-strc', 'fl-review-strc']) {
    const old = opts('b'.repeat(64), 'review');
    f.setReply(() => new Response(null, { status: 204 }));
    await assert.rejects(submitDomainTrade('apyx', op, f.send, old), /仍在核对/);
    const requestId = f.posts.at(-1).requestId;
    const prior = sessionPending('apyx', sessionScope).find(row => row.requestId === requestId);
    assert.equal(prior.reviewEvidence, old.reviewEvidence);
    const reloaded = await import('../src/domain-trade-requests.ts?restart=' + op);
    f.setReply(() => Response.json({ ok: true }));
    for (const action of ['review', 'handoff']) {
      const result = await reloaded.submitDomainTrade('apyx', op, f.send, opts('c'.repeat(64), action));
      assert.equal(result.state, 'submitted');
      assert.notEqual(f.posts.at(-1).requestId, requestId);
      assert.deepEqual(reloaded.sessionPending('apyx', sessionScope).find(row => row.requestId === requestId), prior);
    }
  }
});
