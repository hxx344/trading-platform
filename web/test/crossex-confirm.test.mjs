import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeTradeRequest } from '../src/api.ts';
import { currentTaskAccount } from '../src/crossex/crossex-display.ts';
import { orderCommands } from '../src/crossex/order-commands.ts';
import { sessionPending, submitDomainTrade } from '../src/domain-trade-requests.ts';
import {
  attachStepUpHost, cancelStepUp, completeStepUp, invalidateStepUpSession, StepUpCancelledError,
} from '../src/shared/step-up-client.ts';

test('CX-FRESH-CONFIRM 确认返回时用实时账户年龄裁决，5999 毫秒可启动而 6000 毫秒拒绝', async () => {
  const account = { uid: '31415', at: 10000, positions: { GATE: '0', BINANCE: '0', OKX: '0' } };
  const state = { account, now: account.at };
  const preview = { previewId: 'preview', expiresAt: account.at + 30000, account, pricing: {},
    plan: { action: 'open', short: 'BINANCE', qty: '6', slice: '2', mode: 'fok' } };
  for (const elapsed of [5999, 6000]) {
    let now = account.at + 5998;
    const current = { preview, state, deny: null, unavailable: false, serverNow: () => now };
    const writes = [];
    const { start } = orderCommands({
      state, draft: {}, livePreview: preview, latest: { current }, perform: work => work(),
      tradeInvalid: () => false, executionGrants: () => ({}),
      tradeDialog: { confirm: async () => { now = account.at + elapsed; return true; } },
      setPreview: value => { current.preview = value; }, write: async (...args) => writes.push(args),
    });
    if (elapsed === 5999) {
      await start();
      assert.equal(writes.length, 1);
      assert.equal(writes[0][0], 'start');
      assert.equal(writes[0][1].previewId, preview.previewId);
    } else {
      await assert.rejects(start(), /预览已失效|账户现场已过期/);
      assert.equal(current.preview, null);
      assert.deepEqual(writes, []);
    }
  }
});

test('CX-FRESH-CONFIRM 二次验证只在重放前复核，过期或取消不重发，未传检查的其他模块仍按原号重放', async t => {
  const state = { account: { uid: '31415', at: 10000 } };
  let elapsed, now, attempts, checks;
  const detach = attachStepUpHost(prompt => {
    if (!prompt) return;
    queueMicrotask(() => {
      if (elapsed === 'cancel') return cancelStepUp(undefined, prompt.id);
      now = state.account.at + elapsed;
      completeStepUp({ token: 'fixture', expiresAt: Date.now() + 300000, method: 'password' }, prompt.id);
    });
  });
  t.after(() => { detach(); invalidateStepUpSession(); });
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    attempts.push([url, init.body]);
    if (attempts.length === 1) return Response.json({ code: 'step_up_required', scope: 'trade', methods: ['password'] }, { status: 403 });
    assert.equal(init.headers['x-pa-stepup-token'], 'fixture');
    return Response.json({ message: '已受理' });
  });
  for (const [path, age, expected] of [
    ['/api/crossex/start', 5999, 2], ['/api/crossex/start', 6000, 1],
    ['/api/crossex/start', 'cancel', 1], ['/api/exdiv-arb/open', 6000, 2],
  ]) {
    invalidateStepUpSession();
    elapsed = age;
    now = state.account.at + 5998;
    attempts = [];
    checks = [];
    const guarded = path === '/api/crossex/start';
    const request = writeTradeRequest(path, { requestId: crypto.randomUUID() }, guarded ? {
      canReplay: () => { checks.push(attempts.length); return !!currentTaskAccount(state, now); },
    } : undefined);
    if (expected === 1) await assert.rejects(request, StepUpCancelledError);
    else assert.equal((await request).message, '已受理');
    assert.equal(attempts.length, expected);
    if (expected === 2) assert.deepEqual(attempts[1], attempts[0]);
    assert.deepEqual(checks, guarded && age !== 'cancel' ? [1] : []);
  }
});

test('CX-FRESH-CONFIRM 新号保存后拒发仅撤本次新号，原号仍可查，已发结果未知继续待核', async t => {
  const sessionScope = 'a'.repeat(64), other = 'b'.repeat(64);
  const original = { operation: 'balance', sessionScope, requestId: crypto.randomUUID() };
  const unrelated = { operation: 'start', sessionScope: other, requestId: crypto.randomUUID() };
  const pathname = '/' + crypto.randomUUID();
  const values = new Map([['tp:pending-trade:v1:' + pathname + ':crossex', JSON.stringify([original, unrelated])]]);
  const storage = { getItem: key => values.get(key) ?? null, setItem: (k, v) => values.set(k, v), removeItem: k => values.delete(k) };
  for (const [key, value] of [['location', { pathname }], ['sessionStorage', storage]]) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }
  const reads = [], sends = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const query = Object.fromEntries(new URL(url, 'https://fixture.invalid').searchParams);
    reads.push(query.requestId);
    return Response.json({ version: 1, ...query, ...(query.requestId === original.requestId
      ? { state: 'accepted', receipt: { acceptedAt: 10000, reference: { kind: 'job', id: 'a' } }, result: { state: 'unavailable' } }
      : { state: 'unknown' }) });
  });
  const submit = (operation, beforeSend) => submitDomainTrade('crossex', operation, async id => {
    sends.push(id);
    throw new Error('响应丢失');
  }, { sessionScope, beforeSend, accepts: r => !!r.message });
  const expired = () => {
    assert.equal(sessionPending('crossex', sessionScope).length, 2);
    throw new Error('账户现场已过期');
  };
  await assert.rejects(submit('start', expired), /账户现场已过期/);
  assert.deepEqual(sends, []);
  assert.deepEqual(reads, []);
  assert.deepEqual(sessionPending('crossex', sessionScope), [original]);
  assert.deepEqual(sessionPending('crossex', other), [unrelated]);
  assert.deepEqual(await submit('balance', expired), { state: 'recovered', requestId: original.requestId });
  assert.deepEqual(reads, [original.requestId]);
  await assert.rejects(submit('start', () => {}), /仍在核对原请求/);
  assert.equal(sends.length, 1);
  assert.deepEqual(reads, [original.requestId, sends[0]]);
  assert.deepEqual(sessionPending('crossex', sessionScope), [{ operation: 'start', sessionScope, requestId: sends[0] }]);
  assert.deepEqual(sessionPending('crossex', other), [unrelated]);
});
