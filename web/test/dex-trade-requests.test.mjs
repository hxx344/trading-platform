import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createPendingDexCommands, dexCommandStatusUrl, dexPendingCommands, submitDexCommand } from '../src/varlighter/dex-trade-requests.ts';

const fingerprint = canonical => createHash('sha256').update(canonical).digest('base64url');

test('刷新后只保留原编号和目标，阻止再发同一操作并允许独立减险', () => {
  const entries = new Map();
  const storage = () => ({ getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) });
  const firstNonce = '44111111-eeee-4333-9444-555555555555', nextNonce = '44111111-eeee-4333-9444-555555555556';
  const first = 'dex-v2-live-settings-write-' + firstNonce + '.' + fingerprint('{"limits":{"maxNotionalUsd":200},"on":true}');
  const next = 'dex-v2-live-settings-stop-' + nextNonce + '.' + fingerprint('{"on":false}');
  const tab = createPendingDexCommands(storage, () => firstNonce);
  tab.begin('live-settings', { on: true, limits: { maxNotionalUsd: 200 } });
  assert.equal([...entries.values()][0].includes('maxNotionalUsd'), false);
  assert.equal(tab.getSnapshot().items[0].sending, true);
  const reloaded = createPendingDexCommands(storage, () => nextNonce);
  assert.deepEqual(reloaded.getSnapshot().items, [{ operation: 'live-settings', target: '', requestId: first, sending: false }]);
  assert.equal(dexCommandStatusUrl(reloaded.getSnapshot().items[0]), `/api/trade-requests/v1/status?domain=dex&operation=live-settings&requestId=${first}`);
  assert.throws(() => reloaded.begin('live-settings', { on: true, limits: { maxNotionalUsd: 300 } }), new RegExp(first));
  assert.equal(reloaded.begin('live-settings', { on: false }).requestId, next);
  assert.equal(reloaded.clear(first), true);
  assert.deepEqual(reloaded.getSnapshot().items.map(item => item.requestId), [next]);
});

test('无法存储编号时拒绝发送，损坏的记录保留到用户核对', () => {
  const broken = createPendingDexCommands(() => ({ getItem: () => '{broken' }));
  assert.equal(broken.getSnapshot().storage, 'invalid');
  assert.throws(() => broken.begin('live-resume', {}), /尚未发送/);
  const nonce = '44111111-eeee-4333-9444-555555555555';
  const oldId = 'dex-v1-live-resume-write-' + nonce;
  const differentOperation = 'dex-v1-scalp-resume-write-' + nonce + '.' + fingerprint('{}');
  for (const requestId of [nonce, oldId, differentOperation]) {
    const incompatible = createPendingDexCommands(() => ({
      getItem: () => JSON.stringify([{ operation: 'live-resume', target: '', requestId }]),
    }));
    assert.equal(incompatible.getSnapshot().storage, 'invalid');
  }
  const writeFailed = createPendingDexCommands(() => ({ getItem: () => null, setItem: () => { throw new Error('disk'); } }));
  assert.throws(() => writeFailed.begin('scalp-resume', {}), /尚未发送/);
  assert.deepEqual(writeFailed.getSnapshot().items, []);
});

test('存储拒绝写入时，纯停用保留原编号，旧有待查编号和混合设置仍受门禁', () => {
  const pendingId = 'dex-v1-pair-mode-stop-44111111-eeee-4333-9444-555555555555.' + fingerprint('{"mode":"off","revision":1,"symbol":"A"}');
  const stopNonce = '44111111-eeee-4333-9444-555555555556';
  const stopId = 'dex-v2-live-settings-stop-' + stopNonce + '.' + fingerprint('{"on":false}');
  const storage = () => ({
    getItem: () => JSON.stringify([{ operation: 'pair-mode', target: '停用 A', requestId: pendingId }]),
    setItem: () => { throw new Error('quota'); },
  });
  const tab = createPendingDexCommands(storage, () => stopNonce);
  assert.throws(() => tab.begin('pair-mode', { symbol: 'A', mode: 'off', revision: 1 }), new RegExp(pendingId));
  assert.throws(() => tab.begin('live-settings', { on: false, limits: { maxOpen: 10 } }), /尚未发送/);
  assert.equal(tab.begin('live-settings', { on: false }).requestId, stopId);
  assert.deepEqual(tab.getSnapshot().items.map(item => [item.requestId, item.transient]), [[pendingId, undefined], [stopId, true]]);
  assert.equal(tab.clear(stopId), true);
  assert.deepEqual(tab.getSnapshot().items.map(item => item.requestId), [pendingId]);
});

test('无法读取浏览器存储时，停止测速和关闭实盘仍用原带号路径，持续失联时同一目标不会再次提交', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new Error('blocked'); } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (path, options) => {
    const body = JSON.parse(options.body);
    sent.push({ path, method: options.method, csrf: options.headers['x-pa-executor'], body });
    if (body.input.runId === 'ob-ipc-loss') {
      return Response.json({ version: 1, domain: 'dex', operation: 'order-bench-stop', requestId: body.requestId, state: 'unknown' }, { status: 502 });
    }
    if (body.input.runId === 'ob-old-dex') {
      return Response.json({ code: 'dex_command_unsupported', notSentRequestId: body.requestId }, { status: 404 });
    }
    throw new Error('response lost');
  });
  await assert.rejects(submitDexCommand('order-bench-stop', { runId: 'ob-anchored' }), /请查询原编号/);
  await assert.rejects(submitDexCommand('live-settings', { on: false }), /请查询原编号/);
  await assert.rejects(submitDexCommand('order-bench-stop', { runId: 'ob-ipc-loss' }), /请查询原编号/);
  await assert.rejects(submitDexCommand('order-bench-stop', { runId: 'ob-old-dex' }), /本次转发未派发，保留原编号/);
  await assert.rejects(submitDexCommand('order-bench-stop', { runId: 'ob-anchored' }), /已有待核对请求/);
  await assert.rejects(submitDexCommand('live-settings', { on: true }), /尚未发送/);
  await assert.rejects(submitDexCommand('live-close', { id: 'position-A' }), /尚未发送/);
  assert.deepEqual(sent.map(item => [item.path, item.method, item.csrf, item.body.input]), [
    ['/api/varlighter/commands/v1/order-bench-stop', 'POST', '1', { runId: 'ob-anchored' }],
    ['/api/varlighter/commands/v1/live-settings', 'POST', '1', { on: false }],
    ['/api/varlighter/commands/v1/order-bench-stop', 'POST', '1', { runId: 'ob-ipc-loss' }],
    ['/api/varlighter/commands/v1/order-bench-stop', 'POST', '1', { runId: 'ob-old-dex' }],
  ]);
  const pending = dexPendingCommands.getSnapshot().items;
  assert.deepEqual(pending.map(item => item.requestId), sent.map(item => item.body.requestId));
  for (const [index, item] of pending.entries()) {
    const prefix = 'dex-v2-' + item.operation + '-stop-';
    const [header, hash] = item.requestId.split('.');
    assert.equal(header.slice(0, -36), prefix);
    assert.match(header.slice(-36), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(hash, fingerprint(JSON.stringify(sent[index].body.input)));
    assert.equal(new URL(dexCommandStatusUrl(item), 'http://fixture').searchParams.get('requestId'), item.requestId);
  }
});

test('一键平净仓按 symbol+direction 隔离 target，与单笔平仓互不冲突', () => {
  const entries = new Map();
  const storage = () => ({ getItem: key => entries.get(key) ?? null, setItem: (key, value) => entries.set(key, value), removeItem: key => entries.delete(key) });
  let seq = 0;
  const nonce = () => `44111111-eeee-4333-9444-55555555550${++seq}`;
  const tab = createPendingDexCommands(storage, nonce);
  const nvda = tab.begin('live-close', { symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', ids: ['s1', 's2'] });
  const aapl = tab.begin('live-close', { symbol: 'xyz:AAPL|entropy:AAPL', direction: 'a_rich', ids: ['a1', 'a2'] });
  const single = tab.begin('live-close', { id: 's3' });
  assert.equal(nvda.target, 'xyz:NVDA|entropy:NVDA:a_cheap');
  assert.equal(aapl.target, 'xyz:AAPL|entropy:AAPL:a_rich');
  assert.equal(single.target, 's3');
  assert.throws(() => tab.begin('live-close', { symbol: 'xyz:NVDA|entropy:NVDA', direction: 'a_cheap', ids: ['s1', 's2'] }), new RegExp(nvda.requestId));
});

test('请求指纹使用将发送的 JSON 快照，保留数组顺序和 Unicode', () => {
  let saved;
  const storage = () => ({ getItem: () => null, setItem: (_key, value) => { saved = value; } });
  const nonce = '44111111-eeee-4333-9444-555555555555';
  const tab = createPendingDexCommands(storage, () => nonce);
  const source = { on: false, limits: { z: '配对', a: [undefined, Infinity, -0, 17] }, ignored: undefined };
  const submission = tab.begin('live-settings', source);
  source.limits.a.push(99);
  source.limits.z = '改动后';
  assert.deepEqual(submission.input, { on: false, limits: { z: '配对', a: [null, null, 0, 17] } });
  assert.equal(submission.requestId, 'dex-v2-live-settings-write-' + nonce + '.'
    + fingerprint('{"limits":{"a":[null,null,0,17],"z":"配对"},"on":false}'));
  assert.equal(Object.hasOwn(JSON.parse(saved)[0], 'input'), false);
});

test('P1-9：StepUpCancelledError 与前置 401/403（step_up_required/csrf/read_only）释放槽位防自锁，其他失败仍保留原编号', async t => {
  const { ApiError } = await import('../src/api.ts');
  const { attachStepUpHost, cancelStepUp, clearStepUpToken, StepUpCancelledError } = await import('../src/shared/step-up-client.ts');
  const entries = new Map();
  const pending = createPendingDexCommands(() => ({
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: key => entries.delete(key),
  }));
  clearStepUpToken();
  t.after(() => { clearStepUpToken(); });

  // 1) StepUpCancelledError：挂起弹窗被用户取消 -> 立即清槽、原样抛出 StepUpCancelledError、允许立刻重试
  const detach = attachStepUpHost(prompt => {
    if (prompt) queueMicrotask(() => cancelStepUp('用户取消校验', prompt.id));
  });
  t.after(detach);
  let mode = 'step_up_cancel';
  t.mock.method(globalThis, 'fetch', async () => {
    if (mode === 'step_up_cancel') {
      return Response.json({ code: 'step_up_required', message: '需要二次校验', methods: ['totp'] }, { status: 403 });
    }
    if (mode === 'step_up_unrecoverable') {
      return Response.json({ code: 'step_up_required', message: '无可用验证因子', methods: [] }, { status: 403 });
    }
    if (mode === 'csrf') {
      return Response.json({ code: 'csrf', message: '缺少本页面请求标记' }, { status: 403 });
    }
    if (mode === 'read_only') {
      return Response.json({ code: 'read_only', message: '只读令牌不能执行写操作' }, { status: 403 });
    }
    if (mode === 'unauthorized') {
      return Response.json({ code: 'unauthorized', message: '登录已过期' }, { status: 401 });
    }
    if (mode === 'forbidden_unknown') {
      return Response.json({ code: 'upstream_forbidden', message: '上游拒绝' }, { status: 403 });
    }
    return Response.json({ code: 'bad_gateway', message: '网关超时' }, { status: 502 });
  });

  await assert.rejects(
    submitDexCommand('live-resume', {}, undefined, pending),
    err => err instanceof StepUpCancelledError && err.message === '用户取消校验',
  );
  assert.deepEqual(pending.getSnapshot().items, [], '取消二次校验后必须清空待查槽位');

  // 2) 前置 403 step_up_required（unrecoverable）、csrf、read_only 与 401：均清槽并保留 ApiError 原错
  for (const [caseMode, expectedStatus] of [
    ['step_up_unrecoverable', 403],
    ['csrf', 403],
    ['read_only', 403],
    ['unauthorized', 401],
  ]) {
    mode = caseMode;
    await assert.rejects(
      submitDexCommand('live-resume', {}, undefined, pending),
      err => err instanceof ApiError && err.status === expectedStatus,
    );
    assert.deepEqual(pending.getSnapshot().items, [], `${caseMode} 必须释放槽位`);
  }

  // 3) 非白名单 403 与 502：不得误清槽位，保留原编号防重复提交
  mode = 'forbidden_unknown';
  await assert.rejects(submitDexCommand('live-resume', {}, undefined, pending), /请查询原编号/);
  assert.equal(pending.getSnapshot().items.length, 1, '未知 403 必须保留原编号');
  pending.clear(pending.getSnapshot().items[0].requestId);

  mode = 'gateway_502';
  await assert.rejects(submitDexCommand('live-resume', {}, undefined, pending), /请查询原编号/);
  assert.equal(pending.getSnapshot().items.length, 1, '502 必须保留原编号');
});
