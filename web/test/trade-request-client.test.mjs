// The page's numbered-request store (web/src/trade-request-client.ts): originals of a retired domain left in the browser
// session (the ASTER pairs' `aster` / `aster-gtx` and retired `cex-wick`) are dropped without an error.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiError } from '../src/api.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../src/shared/step-up-client.ts';
import { createTradeRequestTracker, pendingTradeRequests, readTradeRequest, storedTradeRequests, TradeRequestRejected } from '../src/shared/trade-request-client.ts';

const KEY = 'trading-platform:trade-requests:v1';
const retired = () => [
  { slot: 'transfer:xau', domain: 'aster', operation: 'transfer-switch', requestId: 'exec-v1-' + crypto.randomUUID(), label: '配对开关' },
  { slot: 'unwind:xau', domain: 'aster-gtx', operation: 'start', requestId: crypto.randomUUID(), label: '双边拆单' },
  { slot: 'cex-wick:start', domain: 'cex-wick', operation: 'start', requestId: crypto.randomUUID(), label: 'CEX 接针启动' },
];

function store(raw) {
  const values = new Map(raw === undefined ? [] : [[KEY, raw]]);
  return { values, storage: () => ({ getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) }) };
}

test('会话存储里已下线域（aster、aster-gtx、cex-wick）的待核对原号被静默丢弃，其他域照常保留；格式错误仍按无法读取处理', () => {
  const kept = { slot: 'job:1:stop', domain: 'execution', operation: 'stop', requestId: 'exec-v1-' + crypto.randomUUID(), label: '合约任务' };
  assert.deepEqual(storedTradeRequests(JSON.stringify([...retired(), kept])), { records: [kept], dropped: 3 });
  assert.deepEqual(pendingTradeRequests(JSON.stringify(retired())), []);
  assert.deepEqual(storedTradeRequests(null), { records: [], dropped: 0 });
  assert.throws(() => pendingTradeRequests(JSON.stringify([{ ...kept, requestId: 'not-a-number' }])), /无法读取本地交易请求/);
  assert.throws(() => pendingTradeRequests(JSON.stringify([{ ...kept, domain: 7 }])), /无法读取本地交易请求/);
  // An unknown domain that is not one of the two retired ones (e.g. added by a newer version before a rollback) is not dropped.
  assert.throws(() => pendingTradeRequests(JSON.stringify([{ ...kept, domain: 'future-domain' }])), /无法读取本地交易请求/);
  assert.throws(() => pendingTradeRequests(JSON.stringify([...retired(), { ...kept, domain: 'future-domain' }])), /无法读取本地交易请求/);
  assert.throws(() => pendingTradeRequests(JSON.stringify([null])), /无法读取本地交易请求/);
  assert.throws(() => pendingTradeRequests('{}'), /无法读取本地交易请求/);
});

test('只剩已下线域的原号时：不核对、不报错，存储被清掉，新请求照常编号发送', async () => {
  const { values, storage } = store(JSON.stringify(retired()));
  const reads = [];
  const tracker = createTradeRequestTracker({ storage, makeId: () => crypto.randomUUID(), read: async (...args) => { reads.push(args); return { state: 'unknown' }; } });
  assert.equal(tracker.has('job:1:stop'), false);
  assert.equal(values.has(KEY), false);
  assert.equal(tracker.snapshot(), null);
  const sent = [];
  const answer = await tracker.submit({ slot: 'job:1:stop', label: '合约任务', domain: 'execution', operation: 'stop' }, async requestId => { sent.push(requestId); return { ok: true }; });
  assert.deepEqual(answer, { state: 'submitted', value: { ok: true } });
  assert.equal(sent.length, 1);
  assert.match(sent[0], /^exec-v1-/);
  assert.deepEqual(reads, []);
});

test('已下线域的原号与其他域的原号混存时，只丢前者，后者仍按原号核对', async () => {
  const kept = { slot: 'job:2:stop', domain: 'execution', operation: 'stop', requestId: 'exec-v1-' + crypto.randomUUID(), label: '合约任务' };
  const { values, storage } = store(JSON.stringify([retired()[0], kept, retired()[1]]));
  const reads = [];
  const tracker = createTradeRequestTracker({ storage, read: async (domain, operation, requestId) => { reads.push({ domain, operation, requestId }); return { state: 'unknown' }; } });
  assert.equal(tracker.has('job:2:stop'), true);
  assert.deepEqual(JSON.parse(values.get(KEY)), [kept]);
  await assert.rejects(tracker.submit({ slot: 'job:2:stop', label: '合约任务', domain: 'execution', operation: 'stop' }, async () => ({})), /已保留原请求编号/);
  assert.deepEqual(reads, [{ domain: 'execution', operation: 'stop', requestId: kept.requestId }]);
});

test('readTradeRequest 支持传入 AbortSignal 或 { signal, timeoutMs }，并在版本或字段不匹配时返回 unavailable', async t => {
  const requestId = 'exec-v1-' + crypto.randomUUID();
  let reply = () => Response.json({ version: 1, domain: 'execution', operation: 'confirm', requestId, state: 'unknown' });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (reply === 'hang') {
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
      });
    }
    return reply();
  });

  const controller = new AbortController();
  assert.deepEqual(await readTradeRequest('execution', 'confirm', requestId, controller.signal), { state: 'unknown' });
  reply = 'hang';
  const aborted = readTradeRequest('execution', 'confirm', requestId, controller.signal);
  controller.abort(new DOMException('cancelled', 'AbortError'));
  await assert.rejects(aborted, { name: 'AbortError' });

  reply = () => Response.json({ version: 2, domain: 'execution', operation: 'confirm', requestId, state: 'unknown' });
  assert.deepEqual(await readTradeRequest('execution', 'confirm', requestId), { state: 'unavailable' });

  reply = () => Response.json({ version: 1, domain: 'execution', operation: 'other', requestId, state: 'unknown' });
  assert.deepEqual(await readTradeRequest('execution', 'confirm', requestId), { state: 'unavailable' });

  t.mock.timers.enable({ apis: ['setTimeout'] });
  reply = 'hang';
  let rejected = false;
  const timed = readTradeRequest('execution', 'confirm', requestId, { timeoutMs: 250 }).catch(error => { rejected = true; throw error; });
  t.mock.timers.tick(249);
  await Promise.resolve();
  assert.equal(rejected, false);
  t.mock.timers.tick(1);
  await assert.rejects(timed, { name: 'TimeoutError' });
});

test('P1-1：trade-request-client 对 Step-Up 取消与前置 401/403 释放槽位支持立即重试，502 仍保留原号核对', async () => {
  const { values, storage } = store();
  const reads = [];
  const tracker = createTradeRequestTracker({
    storage,
    makeId: () => crypto.randomUUID(),
    read: async (...args) => { reads.push(args); return { state: 'unknown' }; },
  });
  const spec = { slot: 'oil-confirm', label: '原油双腿确认', domain: 'execution', operation: 'confirm' };

  for (const err of [
    new StepUpCancelledError('已取消二次校验'),
    new StepUpUnavailableError('二次校验弹窗渲染异常'),
    new ApiError('未登录', 401, 'unauthorized'),
    new ApiError('需二次验证', 403, 'step_up_required'),
    new ApiError('csrf', 403, 'csrf'),
    new ApiError('read_only', 403, 'read_only'),
  ]) {
    await assert.rejects(
      tracker.submit(spec, async () => { throw err; }),
      caught => caught === err,
    );
    assert.equal(tracker.has(spec.slot), false, `前置拒绝不应锁槽位：${err.message}`);
    assert.equal(values.has(KEY), false);
    assert.equal(reads.length, 0);
  }

  // 解锁后重试可直接发送并成功
  const ok = await tracker.submit(spec, async requestId => ({ id: requestId }));
  assert.equal(ok.state, 'submitted');
  assert.equal(tracker.has(spec.slot), false);

  // 502 仍按结果未知保留原号并反查状态
  await assert.rejects(
    tracker.submit(spec, async () => { throw new ApiError('网关异常', 502); }),
    /已保留原请求编号/,
  );
  assert.equal(tracker.has(spec.slot), true);
  assert.equal(reads.length, 1);
});

test('#85 P2-2：TradeRequestRejected 在权威 rejected 回执时保留 4xx ApiError 具体业务拒因，5xx 保持通用文案', async () => {
  const { storage } = store();
  const tracker = createTradeRequestTracker({
    storage,
    makeId: () => crypto.randomUUID(),
    read: async () => ({ state: 'rejected', code: 'precondition_failed' }),
  });

  await assert.rejects(
    tracker.submit(
      { slot: 'oil-confirm-409', label: '原油双腿确认', domain: 'execution', operation: 'confirm' },
      async () => { throw new ApiError('预览已过期，当前价差超出保护范围', 409, 'preview_expired'); },
    ),
    error => error instanceof TradeRequestRejected
      && error.status === 409
      && error.code === 'preview_expired'
      && error.detail === '预览已过期，当前价差超出保护范围'
      && /提交条件未满足。预览已过期，当前价差超出保护范围/.test(error.message),
  );

  // 5xx 或非 ApiError 不把内部/网关报错当作业务拒因拼入
  await assert.rejects(
    tracker.submit(
      { slot: 'oil-confirm-500', label: '原油双腿确认', domain: 'execution', operation: 'confirm' },
      async () => { throw new ApiError('Internal Server Error', 500, 'internal'); },
    ),
    error => error instanceof TradeRequestRejected
      && error.detail === undefined
      && error.message === '已核实原请求被拒绝，未派发。提交条件未满足。',
  );
});

test('旧追价确认只有人工同意才按同一原号重查，回执不可用时不发起复核', async () => {
  const key = { slot: 'job:j:confirm-not-created', label: '任务', domain: 'execution', operation: 'confirm-not-created' };
  const original = { ...key, requestId: 'exec-v1-' + crypto.randomUUID() };
  const { storage } = store(JSON.stringify([original]));
  const sent = [];
  let state = 'unavailable';
  const tracker = createTradeRequestTracker({ storage, read: async () => ({ state }) });
  const run = allow => tracker.submit(key, async id => { sent.push(id); return { id: 'j' }; },
    { recheckChase: async id => id === original.requestId && allow });
  await assert.rejects(run(true), /暂不可读/);
  state = 'unknown';
  await assert.rejects(run(false), /无法确认/);
  assert.deepEqual(sent, []);
  await run(true);
  assert.deepEqual(sent, [original.requestId]);
  assert.equal(tracker.has(key.slot), false);
});

test('双腿、油价规则、DEX 与原生独立确认的会话存储隔离，保留旧格式和另一登录原号', async () => {
  const { loginStorage, loginReviewKey } = await import('../src/shared/trade-session.ts');
  const { storage } = store();
  const a = loginStorage(storage(), 'a'.repeat(64)), b = loginStorage(storage(), 'b'.repeat(64));
  for (const key of [KEY, 'trading-platform:dex-commands:v1', 'trading-platform:native-spread:confirm:v1:/']) {
    a.setItem(key, '[{"requestId":"a"}]');
    assert.equal(b.getItem(key), null);
    b.setItem(key, '[{"requestId":"b"}]');
    a.removeItem(key);
    assert.equal(b.getItem(key), '[{"requestId":"b"}]');
    b.removeItem(key);
    const raw = '[{"requestId":"legacy"}]';
    storage().setItem(key, raw);
    assert.equal(a.getItem(key), raw);
    storage().setItem(loginReviewKey('a'.repeat(64), 'legacy'), 'review');
    assert.equal(a.getItem(key), null);
    a.setItem(key, '[{"requestId":"other"}]');
    a.removeItem(key);
    assert.equal(b.getItem(key), raw);
    storage().removeItem(loginReviewKey('a'.repeat(64), 'legacy'));
  }
});
