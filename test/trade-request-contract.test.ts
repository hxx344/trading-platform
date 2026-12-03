import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { TRADE_REQUEST_STATUS_PATH, tradeRequestWritePath, type TradeRequestResolution } from '../src/trade-request.ts';
import { tradeRequestStatusHttp, tradeRequestWriteTarget } from '../src/trade-request-http.ts';

const requestId = 'E1EA1007-74e4-441f-9515-fe1519485452';
const query = `domain=execution&operation=confirm&requestId=${requestId}`;

const request = (search: string, sessionId: string | null = 'session-a', signal = new AbortController().signal): ModuleRequest => ({
  url: new URL(`http://localhost${TRADE_REQUEST_STATUS_PATH}?${search}`),
  method: 'GET', params: [], signal,
  ...(sessionId === null ? { access: 'read-token' as const } : { access: 'session' as const, sessionId }),
  async readJson() { throw new Error('查询不得读取提交意图'); },
  guardReply() {},
});

test('v1 查询携带已认证会话和原编号，保留受理与业务结果的独立可读性', async () => {
  const { handle } = tradeRequestStatusHttp({ execution: {
    operations: ['confirm'],
    read(key, { subject }) {
      assert.deepEqual(key, { domain: 'execution', operation: 'confirm', requestId });
      if (subject !== 'session-a') return { state: 'unknown' };
      return { state: 'accepted', receipt: { acceptedAt: 123, reference: { kind: 'job', id: 'original' } }, result: { state: 'unavailable' } };
    },
  } }).routes[0]!;
  const key = { version: 1, domain: 'execution', operation: 'confirm', requestId };
  assert.deepEqual(await handle(request(query)), { status: 200, body: {
    ...key, state: 'accepted', receipt: { acceptedAt: 123, reference: { kind: 'job', id: 'original' } },
    result: { state: 'unavailable' },
  } });
  assert.deepEqual(await handle(request(query, 'session-b')), { status: 200, body: { ...key, state: 'unknown' } });
});

test('v1 查询拒绝重复或额外参数、未知域和操作、余下字符及只读令牌', async () => {
  let reads = 0;
  const { handle } = tradeRequestStatusHttp({ execution: { operations: ['confirm'], read: () => {
    ++reads;
    return { state: 'unknown' };
  } } }).routes[0]!;
  for (const malformed of [
    query + '&requestId=' + requestId, query + '&sessionId=session-a', query + '%0A',
    query.replace('execution', 'other'), query.replace('confirm', 'other'), query.replace('confirm', 'confirm%0A'),
    ...['', '%20' + requestId, requestId + '%09', requestId + '%00', 'a'.repeat(129)].map(id => query.replace(requestId, id)),
  ]) {
    await assert.rejects(async () => handle(request(malformed)), error => error instanceof ContractError && error.status === 400);
  }
  await assert.rejects(async () => handle(request(query, null)), error => error instanceof ContractError && error.status === 403);
  assert.equal(reads, 0);
});

test('v1 查询区分查不到与域不可读，超时不会等待失联的读取', async () => {
  const unavailable = { status: 503, body: { version: 1, domain: 'execution', operation: 'confirm', requestId, state: 'unavailable' } };
  const missingReader = tradeRequestStatusHttp({}).routes[0]!.handle;
  assert.deepEqual(await missingReader(request(query)), unavailable);
  const failingReader = tradeRequestStatusHttp({ execution: { operations: ['confirm'], read() {
    throw new Error('private transport details');
  } } }).routes[0]!.handle;
  assert.deepEqual(await failingReader(request(query)), unavailable);
  const stalledReader = tradeRequestStatusHttp({ execution: { operations: ['confirm'], read: () => new Promise(() => {}) } }).routes[0]!.handle;
  const controller = new AbortController();
  const answer = stalledReader(request(query, 'session-a', controller.signal));
  controller.abort();
  assert.deepEqual(await answer, unavailable);
});

test('v1 查询沿用期权和 CrossEx 原编号，同号跨域交由各自权威核对', async () => {
  const legacy = 'external-cancel-001';
  const { handle } = tradeRequestStatusHttp({
    options: { operations: ['cancel'], read: () => ({ state: 'unknown' }) },
    crossex: { operations: ['cancel'], read: ({ requestId: id }, { subject }) => {
      assert.equal(id, legacy);
      if (subject !== 'session-a') return { state: 'unknown' };
      return { state: 'accepted', receipt: { acceptedAt: null, reference: { kind: 'order', id: 'order-1' } },
        result: { state: 'available', value: { state: 'pending' } } };
    } },
  }).routes[0]!;
  const lookup = (domain: string) => 'domain=' + domain + '&operation=cancel&requestId=' + legacy;
  assert.deepEqual(await handle(request(lookup('options'))), { status: 200, body: {
    version: 1, domain: 'options', operation: 'cancel', requestId: legacy, state: 'unknown',
  } });
  assert.deepEqual(await handle(request(lookup('crossex'), 'session-b')), { status: 200, body: {
    version: 1, domain: 'crossex', operation: 'cancel', requestId: legacy, state: 'unknown',
  } });
  assert.deepEqual(await handle(request(lookup('crossex'))), { status: 200, body: {
    version: 1, domain: 'crossex', operation: 'cancel', requestId: legacy, state: 'accepted',
    receipt: { acceptedAt: null, reference: { kind: 'order', id: 'order-1' } }, result: { state: 'available', value: { state: 'pending' } },
  } });
});

test('v1 查询过滤响应内部字段，缺少可信回执的响应一律暂不可读', async () => {
  let resolution: unknown = { state: 'accepted' };
  const { handle } = tradeRequestStatusHttp({ execution: {
    operations: ['confirm'], read: () => resolution as TradeRequestResolution,
  } }).routes[0]!;
  const key = { version: 1, domain: 'execution', operation: 'confirm', requestId };
  const receipt = { acceptedAt: 1, reference: { kind: 'job', id: 'job-1', private: 'secret' }, session: 'internal' };
  for (resolution of [null, { state: 'accepted' }, { state: 'accepted', receipt, result: { state: 'available' } }, {
    state: 'accepted', receipt: { ...receipt, acceptedAt: -1 }, result: { state: 'unavailable' },
  }]) {
    assert.deepEqual(await handle(request(query)), { status: 503, body: { ...key, state: 'unavailable' } });
  }
  resolution = { state: 'accepted', receipt, result: { state: 'available', value: { status: 'running' }, detail: 'secret' }, extra: 'secret' };
  assert.deepEqual(await handle(request(query)), { status: 200, body: {
    ...key, state: 'accepted', receipt: { acceptedAt: 1, reference: { kind: 'job', id: 'job-1' } },
    result: { state: 'available', value: { status: 'running' } },
  } });
});

test('v1 保留可信的受理回执，无法序列化的业务投影暂不可读', async () => {
  const receipt = { acceptedAt: 42, reference: { kind: 'job', id: 'job-1' } };
  const loop: { self?: unknown } = {};
  loop.self = loop;
  for (const value of [Symbol('value'), () => true, 1n, loop]) {
    const { handle } = tradeRequestStatusHttp({ execution: { operations: ['confirm'], read: () => ({
      state: 'accepted', receipt, result: { state: 'available', value },
    }) } }).routes[0]!;
    assert.deepEqual(await handle(request(query)), { status: 200, body: {
      version: 1, domain: 'execution', operation: 'confirm', requestId,
      state: 'accepted', receipt, result: { state: 'unavailable' },
    } });
  }
});

test('v1 只公开同一主体的持久拒绝和安全错误码', async () => {
  let evidence: unknown = { state: 'rejected', code: 'precondition_failed', diagnostic: 'private detail' };
  const { handle } = tradeRequestStatusHttp({ execution: {
    operations: ['confirm'],
    read: (_, { subject }) => subject === 'session-a' ? evidence as TradeRequestResolution : { state: 'unknown' },
  } }).routes[0]!;
  const key = { version: 1, domain: 'execution', operation: 'confirm', requestId };
  assert.deepEqual(await handle(request(query)), { status: 200, body: { ...key, state: 'rejected', code: 'precondition_failed' } });
  assert.deepEqual(await handle(request(query, 'other-session')), { status: 200, body: { ...key, state: 'unknown' } });
  for (evidence of [{ state: 'rejected' }, { state: 'rejected', code: 'private-error' }]) {
    assert.deepEqual(await handle(request(query)), { status: 503, body: { ...key, state: 'unavailable' } });
  }
});

test('v1 写入只解析已登记原路径，动态匹配要求整个路径', () => {
  const readers = { execution: {
    operations: ['confirm', 'stop'], read: () => ({ state: 'unknown' as const }),
    writePaths: ['/api/confirm', /\/api\/jobs\/[a-f0-9]+\/stop/] as const,
  } };
  for (const path of ['/api/confirm', '/api/jobs/aaa/stop'] as const) {
    assert.deepEqual(tradeRequestWriteTarget(tradeRequestWritePath(path), readers), { original: path, domain: 'execution' });
    assert.equal(tradeRequestWriteTarget(path, readers), undefined);
  }
  for (const path of ['/api/session/logout', '/api/jobs/aaa/stop/extra', '/api/proxy/api/jobs/aaa/stop'] as const) {
    assert.equal(tradeRequestWriteTarget(tradeRequestWritePath(path), readers), undefined);
  }
});
