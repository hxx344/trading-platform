import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api.ts';
import { acceptedFourLegText, acceptedJobText, confirmPendingStop, executeOrderConfirm, executeOrderPreview, leaveOrderPreview } from '../src/dual-leg/order-confirm.ts';
import { createTradeRequestTracker, pendingTradeRequests, TradeRequestPending } from '../src/shared/trade-request-client.ts';

const STORAGE_KEY = 'trading-platform:trade-requests:v1';
const id = number => `12345678-0000-0000-0000-${String(number).padStart(12, '0')}`;
const executionId = number => 'exec-v1-' + id(number);
const accepted = (value, kind = 'job') => ({
  state: 'accepted', receipt: { acceptedAt: 123, reference: { kind, id: 'original' } }, result: { state: 'available', value },
});

test('原只平不开请求未核实时，再次确认保留相同动作并核查当前规则', async () => {
  const { confirms, dialog } = setup();
  const prior = { requestId: executionId(1), settled: 'unknown' };
  assert.equal(await confirmPendingStop(dialog, prior, async () => true, '只平不开'), true);
  assert.match(confirms[0].text, /只平不开.*尚未核实/);
  assert.equal(confirms[0].opts.confirmLabel, '核对并只平不开');
  await assert.rejects(confirmPendingStop(dialog, prior, async () => false, '只平不开'), /当前目标已变化/);
});

function setup({ previewId = 'prev-1', confirmAnswer = true } = {}) {
  let busy = false, currentId = previewId, unanswered = null, message = null, alive = true, seq = 0;
  let resolution = { state: 'unknown' };
  const jobs = [], confirms = [], reads = [];
  const items = new Map();
  let storageFailures = new Set();
  function access(method, action) {
    if (storageFailures.has(method)) throw new Error('storage ' + method + ' unavailable');
    return action();
  }
  const storage = () => ({
    getItem: key => access('getItem', () => items.get(key) ?? null),
    setItem: (key, value) => access('setItem', () => items.set(key, value)),
    removeItem: key => access('removeItem', () => items.delete(key)),
  });
  const tracker = () => createTradeRequestTracker({
    storage, makeId: () => id(++seq), read: async (domain, operation, requestId) => { reads.push({ domain, operation, requestId }); return resolution; },
  });
  const first = tracker();
  const dialog = {
    async confirm(text, opts) { confirms.push({ text, opts }); return confirmAnswer; },
    isAlive: () => alive,
  };
  return {
    dialog, tracker, first, jobs, confirms, reads,
    resolve: next => { resolution = next; },
    storageFailure: (...methods) => { storageFailures = new Set(methods); },
    persisted: () => pendingTradeRequests(items.get(STORAGE_KEY) ?? null),
    seed: (...records) => items.set(STORAGE_KEY, JSON.stringify(records)),
    clearStored: () => items.delete(STORAGE_KEY),
    setBusy: value => { busy = value; },
    setPreview: value => { currentId = value; },
    setAlive: value => { alive = value; },
    state: () => ({ busy, currentId, unanswered, message }),
    options: (overrides = {}) => ({
      previewId,
      confirmText: '确认发送测试单', confirmTitle: '确认实盘执行',
      dialog, slot: 'oil-confirm', label: '原油确认', operation: 'confirm', tracker: first,
      isBusy: () => busy, setBusy: next => { busy = next; }, currentPreviewId: () => currentId,
      send: async requestId => ({ accepted: true, duplicate: false, job: { id: `job-${requestId}`, status: 'accepted' } }),
      formatAccepted: result => acceptedJobText(result, '已受理'),
      onAccepted: result => jobs.push(result.job),
      clearPreview: () => { currentId = undefined; }, setUnanswered: value => { unanswered = value; },
      setMessage: value => { message = value; },
      ...overrides,
    }),
  };
}

test('确认掉答后刷新和重复点击只读原号，待核对与暂不可读均保留编号', async () => {
  const s = setup(), sends = [];
  const send = async number => { sends.push(number); throw new ApiError('暂不可读', 503); };
  await executeOrderConfirm(s.options({ send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.state().unanswered, 'prev-1');
  assert.match(s.state().message.text, /无法确认受理结果/);
  const refreshed = s.tracker();
  s.resolve({ state: 'unavailable' });
  await executeOrderConfirm(s.options({ tracker: refreshed, send }));
  assert.match(s.state().message.text, /暂不可读/);
  assert.equal(s.confirms.length, 1, '重复点击只查询，不打开发送确认');
  const [record] = pendingTradeRequests(refreshed.snapshot());
  assert.equal(record.requestId, executionId(1));
  s.resolve(accepted({ status: 'running' }));
  await executeOrderConfirm(s.options({ tracker: refreshed, send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.ok(s.reads.every(call => call.requestId === record.requestId && call.operation === 'confirm'));
  assert.equal(refreshed.snapshot(), null);
  assert.equal(s.state().currentId, undefined);
  assert.match(s.state().message.text, /已核实受理 original/);
});

test('普通 JSON 错误及伪成功均按原号查询，未知时保留编号', async () => {
  for (const code of [400, 409, 503]) {
    const s = setup(), sends = [];
    const send = async number => {
      sends.push(number);
      throw new ApiError('代理错误', code, 'proxy_conflict');
    };
    await executeOrderConfirm(s.options({ send }));
    assert.deepEqual(sends, [executionId(1)]);
    assert.equal(s.reads[0].requestId, executionId(1));
    assert.equal(s.state().unanswered, 'prev-1');
    assert.equal(pendingTradeRequests(s.first.snapshot())[0].requestId, executionId(1));
    s.resolve(accepted({ status: 'running' }));
    await executeOrderConfirm(s.options({ tracker: s.tracker(), send }));
    assert.deepEqual(sends, [executionId(1)]);
    assert.match(s.state().message.text, /已核实受理/);
  }
  const s = setup();
  await executeOrderConfirm(s.options({ send: async () => ({ job: null }) }));
  assert.equal(s.state().unanswered, 'prev-1');
  assert.equal(s.reads[0].requestId, executionId(1));
  assert.throws(() => acceptedJobText({}, '已受理'), /确认响应缺少任务编号/);
  assert.throws(() => acceptedFourLegText({ group: 'group', jobs: [] }), /确认响应缺少四腿任务编号/);
  assert.match(acceptedFourLegText({ accepted: true, group: 'group12345', jobs: [{ id: 'aaaa1111' }, { id: 'bbbb2222' }] }), /四腿组 group123，任务 aaaa1111、bbbb2222/);
});

test('确认成功、取消、预览切换、并发 busy 和卸载', async () => {
  const ok = setup();
  await executeOrderConfirm(ok.options());
  assert.equal(ok.state().currentId, undefined);
  assert.equal(ok.state().unanswered, null);
  assert.equal(ok.jobs.length, 1);
  assert.equal(ok.first.snapshot(), null);

  const canceled = setup({ confirmAnswer: false });
  let sent = 0;
  const send = async () => { sent++; return {}; };
  await executeOrderConfirm(canceled.options({ send }));
  const changed = setup();
  await executeOrderConfirm(changed.options({ dialog: { async confirm() { changed.setPreview('new-preview'); return true; }, isAlive: () => true }, send }));
  const busy = setup();
  busy.setBusy(true);
  await executeOrderConfirm(busy.options({ send }));
  assert.equal(busy.state().busy, true);
  const raced = setup();
  await executeOrderConfirm(raced.options({
    dialog: { async confirm() { raced.setBusy(true); return true; }, isAlive: () => true }, send,
  }));
  assert.equal(raced.state().busy, true);
  assert.equal(sent, 0);

  const dead = setup();
  await executeOrderConfirm(dead.options({ send: async () => { dead.setAlive(false); throw new Error('断网'); } }));
  assert.equal(dead.state().busy, false);
  assert.equal(dead.state().unanswered, null);
  assert.equal(pendingTradeRequests(dead.first.snapshot()).length, 1);
});

test('离开预览保留待核对状态且切换预览不会误清', async () => {
  let cleared = 0;
  const s = setup();
  const options = { dialog: s.dialog, isBusy: () => false, currentPreviewId: () => 'prev-1', onClear: () => { cleared++; } };
  await leaveOrderPreview({ ...options, unansweredId: null });
  assert.equal(cleared, 1);
  assert.equal(s.confirms.length, 0);
  const denied = setup({ confirmAnswer: false });
  await leaveOrderPreview({ ...options, dialog: denied.dialog, unansweredId: 'prev-1' });
  assert.equal(cleared, 1);
  let current = 'prev-1';
  await leaveOrderPreview({ ...options, unansweredId: 'prev-1', currentPreviewId: () => current,
    dialog: { async confirm() { current = 'prev-2'; return true; }, isAlive: () => true } });
  assert.equal(cleared, 1);
});

test('主域新号有前缀，独立域继续使用原格式；已下线的 ASTER 原号被丢弃，不查也不挡新请求', async () => {
  const s = setup(), writes = [];
  const scope = { slot: 'pair-enabled', label: '启用配对', domain: 'aster', operation: 'transfer-switch' };
  const old = { ...scope, requestId: id(7) };
  s.seed(old);
  assert.equal(s.tracker().snapshot(), null);
  assert.deepEqual(s.persisted(), []);

  s.resolve({ state: 'unknown' });
  const submitNew = async (domain, operation, expected) => {
    await assert.rejects(s.first.submit({ ...scope, slot: domain, domain, operation }, async number => {
      writes.push(number);
      throw new Error('未收到响应');
    }), TradeRequestPending);
    assert.equal(pendingTradeRequests(s.tracker().snapshot()).find(record => record.domain === domain && record.slot === domain).requestId, expected);
  };
  await submitNew('oil-rules', 'enable', executionId(1));
  await submitNew('options', 'rfq', id(2));
  assert.deepEqual(writes, [executionId(1), id(2)]);
  assert.deepEqual(s.reads.map(read => read.domain), ['oil-rules', 'options']);
});

test('原号查到权威拒绝才把曾经掉答的记录清除，第二次点击不提交', async () => {
  const s = setup(), sends = [];
  const send = async number => { sends.push(number); throw new Error('连接中断'); };
  await executeOrderConfirm(s.options({ send }));
  assert.equal(pendingTradeRequests(s.first.snapshot()).length, 1);
  s.resolve({ state: 'rejected', code: 'precondition_failed' });
  const refreshed = s.tracker();
  await executeOrderConfirm(s.options({ tracker: refreshed, send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(refreshed.snapshot(), null);
  assert.equal(s.state().currentId, undefined);
  assert.match(s.state().message.text, /已核实原请求被拒绝，未派发/);
});

test('浏览器存储故障时纯停止仍可提交一次，待核对在本页继续原号查询', async () => {
  const sends = [];
  const tracker = createTradeRequestTracker({ storage() { throw new Error('storage unavailable'); }, makeId: () => id(1), read: async () => ({ state: 'unknown' }) });
  const stop = { slot: 'jobs:stop', domain: 'execution', operation: 'stop', label: '停止任务' };
  const open = { slot: 'order', domain: 'execution', operation: 'confirm', label: '新任务' };
  const send = async number => { sends.push(number); throw new Error('lost'); };
  await assert.rejects(tracker.submit(open, send), /操作尚未发送/);
  await assert.rejects(tracker.submit(stop, send, { allowUnstoredStop: true }), TradeRequestPending);
  assert.equal(pendingTradeRequests(tracker.snapshot())[0].requestId, executionId(1));
  await assert.rejects(tracker.submit(stop, send, { allowUnstoredStop: true }), TradeRequestPending);
  assert.deepEqual(sends, [executionId(1)]);
});

test('首个停发未抵达时，刷新后只在用户确认并核对当前目标后再停，原号继续可查', async () => {
  const s = setup(), sends = [];
  const stop = { slot: 'task:one:stop', domain: 'execution', operation: 'stop', label: '停止任务' };
  const send = async number => {
    sends.push(number);
    if (number === executionId(1)) throw new Error('未送达');
    return { id: 'one', stopRequested: true };
  };
  let valid = false, verified = 0;
  const replacePending = original => confirmPendingStop(s.dialog, original, async () => { verified++; return valid; });
  const options = { allowUnstoredStop: true, replacePending };
  await assert.rejects(s.first.submit(stop, send, options), TradeRequestPending);
  assert.equal(s.confirms.length, 0);
  const refreshed = s.tracker();
  await assert.rejects(refreshed.submit(stop, send, options), /当前目标已变化/);
  assert.equal(verified, 1);
  assert.deepEqual(sends, [executionId(1)]);
  valid = true;
  assert.equal((await refreshed.submit(stop, send, options)).state, 'submitted');
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
  const [original] = pendingTradeRequests(refreshed.snapshot());
  assert.deepEqual(original, { ...stop, requestId: executionId(1), retained: true });
  await assert.rejects(refreshed.recover(original), TradeRequestPending);
  assert.equal(s.reads.at(-1).requestId, executionId(1));
});

test('同一预览的未知结果只查原号，明确核对后可发送新的四腿预览并保留原双腿编号', async () => {
  const s = setup(), sends = [];
  const lost = async request => { sends.push(request); throw new Error('未送达'); };
  await executeOrderConfirm(s.options({ send: lost }));
  await executeOrderConfirm(s.options({ tracker: s.tracker(), send: lost }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.confirms.length, 1);
  s.setPreview('prev-2');
  const four = {
    previewId: 'prev-2', operation: 'confirm-four-leg', tracker: s.tracker(),
    formatAccepted: acceptedFourLegText, onAccepted: result => s.jobs.push(...result.jobs),
  };
  await executeOrderConfirm(s.options({ ...four, send: async number => {
    sends.push(number);
    return { accepted: true, group: 'group-new', jobs: [{ id: 'job-one' }, { id: 'job-two' }] };
  } }));
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
  assert.equal(s.confirms.at(-1).opts.confirmLabel, '已核对，发送新预览');
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()).map(({ requestId, target, operation, retained }) => ({ requestId, target, operation, retained })),
    [{ requestId: executionId(1), target: 'prev-1', operation: 'confirm', retained: true }]);
});

test('在新预览核对到原请求受理时保留当前预览', async () => {
  const s = setup(), sent = [];
  await executeOrderConfirm(s.options({ send: async () => { throw new Error('掉答'); } }));
  s.setPreview('prev-2');
  s.resolve(accepted({ status: 'running' }));
  await executeOrderConfirm(s.options({ previewId: 'prev-2', send: async number => { sent.push(number); } }));
  assert.deepEqual(sent, []);
  assert.equal(s.state().currentId, 'prev-2');
  assert.equal(s.first.snapshot(), null);
});

test('已保存的停止原号在存储读失败后仍可见，再停必须查原号并核对目标', async () => {
  const s = setup();
  const stop = { slot: 'task:one:stop', domain: 'execution', operation: 'stop', label: '停止任务', target: 'one' };
  const sends = [], evidence = [];
  const send = async requestId => {
    sends.push(requestId);
    if (requestId === executionId(1)) throw new Error('stop reply lost');
    evidence.push('POST');
    return { id: 'one' };
  };
  let confirm = false, valid = false;
  const dialog = {
    async confirm(text) {
      assert.match(text, new RegExp(executionId(1)));
      assert.equal(s.reads.length, evidence.filter(item => item === 'GET + confirm').length + 2);
      assert.equal(s.reads.at(-1).requestId, executionId(1));
      evidence.push('GET + confirm');
      return confirm;
    },
    isAlive: () => true,
  };
  const opts = {
    allowUnstoredStop: true,
    replacePending: original => confirmPendingStop(dialog, original, async () => { evidence.push('verify target'); return valid; }),
  };

  await assert.rejects(s.first.submit(stop, send, opts), TradeRequestPending);
  assert.equal(s.persisted()[0].requestId, executionId(1));
  s.storageFailure('getItem');
  assert.equal(s.first.has(stop.slot), true);
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()), s.persisted());
  await assert.rejects(s.first.submit(stop, send, opts), TradeRequestPending);
  confirm = true;
  await assert.rejects(s.first.submit(stop, send, opts), /当前目标已变化/);
  assert.deepEqual(sends, [executionId(1)]);
  valid = true;
  assert.equal((await s.first.submit(stop, send, opts)).state, 'submitted');
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
  assert.deepEqual(evidence, ['GET + confirm', 'GET + confirm', 'verify target', 'GET + confirm', 'verify target', 'POST']);
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [{ ...stop, requestId: executionId(1), retained: true }]);
});

test('受理已确认时删除失败仍显示结果，存储恢复后同一预览不会再次提交', async () => {
  const s = setup(), sends = [];
  const send = async requestId => { sends.push(requestId); throw new Error('reply lost'); };
  await executeOrderConfirm(s.options({ send }));
  s.resolve(accepted({ status: 'running' }));
  s.storageFailure('removeItem');
  await executeOrderConfirm(s.options({ send }));
  assert.match(s.state().message.text, /已核实受理 original/);
  assert.equal(s.state().unanswered, null);
  assert.equal(s.state().currentId, undefined);
  assert.equal(s.first.snapshot(), null);
  assert.equal(s.persisted()[0].requestId, executionId(1));

  s.storageFailure();
  assert.equal(s.first.snapshot(), null);
  assert.deepEqual(s.persisted(), []);
  s.setPreview('prev-1');
  await executeOrderConfirm(s.options({ send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.confirms.length, 1);
  assert.equal(s.reads.length, 2);
  assert.match(s.state().message.text, /已核实受理 original/);

  s.setPreview('prev-2');
  await executeOrderConfirm(s.options({ previewId: 'prev-2' }));
  assert.equal(s.jobs.length, 1);
  assert.equal(s.confirms.at(-1).opts.confirmLabel, '确定发送');
});

test('拒绝已确认时重写失败仍显示拒绝，恢复时只清该原号', async () => {
  const s = setup(), sends = [];
  const other = { slot: 'other-stop', domain: 'execution', operation: 'stop', label: '另一笔请求', requestId: id(90) };
  s.seed(other);
  const send = async requestId => { sends.push(requestId); throw new Error('reply lost'); };
  await executeOrderConfirm(s.options({ send }));
  s.resolve({ state: 'rejected', code: 'precondition_failed' });
  s.storageFailure('setItem');
  for (let i = 0; i < 2; i++) {
    await executeOrderConfirm(s.options({ send }));
    assert.match(s.state().message.text, /已核实原请求被拒绝/);
    assert.equal(s.state().unanswered, null);
  }
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.confirms.length, 1);
  assert.equal(s.reads.length, 2);
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [other]);
  assert.deepEqual(s.persisted().map(record => record.requestId), [id(90), executionId(1)]);

  s.storageFailure();
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [other]);
  assert.deepEqual(s.persisted(), [other]);
  await executeOrderConfirm(s.options({ send }));
  assert.match(s.state().message.text, /已核实原请求被拒绝/);
  assert.deepEqual(sends, [executionId(1)]);
});

test('停止 POST 已应答但存储随后失读，本页保留受理，恢复清理后允许下一次独立操作', async () => {
  const s = setup(), sends = [];
  const stop = { slot: 'task:one:stop', domain: 'execution', operation: 'stop', label: '停止任务' };
  const opts = { allowUnstoredStop: true };
  const send = async requestId => {
    sends.push(requestId);
    if (requestId === executionId(1)) s.storageFailure('getItem');
    return { id: 'one' };
  };
  assert.equal((await s.first.submit(stop, send, opts)).state, 'submitted');
  const replay = await s.first.submit(stop, send, opts);
  assert.equal(replay.state, 'recovered');
  assert.deepEqual(replay.acceptance, { state: 'acknowledged', requestId: executionId(1) });
  assert.equal(s.first.snapshot(), null);
  assert.equal(s.persisted()[0].requestId, executionId(1));

  s.storageFailure();
  assert.equal(s.first.snapshot(), null);
  assert.deepEqual(s.persisted(), []);
  assert.equal((await s.first.submit(stop, send, opts)).state, 'recovered');
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal((await s.first.submit(stop, send, opts)).state, 'submitted');
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
});

const transition = { slot: 'oil-confirm', domain: 'execution', operation: 'confirm', label: '原油确认', requestId: id(90) };

test('无目标过渡记录须返回取得另一份预览并明确复核，原号保留且不填目标', async () => {
  const s = setup(), sends = [];
  s.seed(transition);
  const send = async requestId => { sends.push(requestId); return { accepted: true, job: { id: 'job-new' } }; };
  await executeOrderConfirm(s.options({ send }));
  await executeOrderConfirm(s.options({ send }));
  assert.match(s.state().message.text, /缺少预览关联，请返回并重新预览/);
  assert.deepEqual(s.persisted(), [transition]);
  assert.equal(s.confirms.length, 0);

  await leaveOrderPreview({
    dialog: s.dialog, isBusy: () => false, currentPreviewId: () => s.state().currentId,
    unansweredId: s.state().unanswered, onClear: () => s.setPreview(undefined),
  });
  assert.equal(s.state().currentId, undefined);
  s.setPreview('prev-2');
  const confirmNew = { ...s.dialog, confirm: async () => false };
  await executeOrderConfirm(s.options({ previewId: 'prev-2', dialog: confirmNew, send }));
  await executeOrderConfirm(s.options({
    previewId: 'prev-2', send,
    dialog: { ...s.dialog, async confirm() { s.setPreview('prev-3'); return true; } },
  }));
  assert.deepEqual(sends, []);
  await executeOrderConfirm(s.options({ previewId: 'prev-3', send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.confirms.at(-1).opts.confirmLabel, '已核对，发送新预览');
  assert.match(s.confirms.at(-1).text, new RegExp(id(90)));
  assert.deepEqual(s.persisted(), [{ ...transition, retained: true }]);
  assert.ok(s.reads.every(call => call.requestId === id(90)));
});

test('无目标过渡记录核实终态后清掉当次预览，点击旧预览不会派发', async () => {
  for (const resolution of [accepted({}), { state: 'rejected', code: 'precondition_failed' }]) {
    const s = setup();
    s.seed(transition);
    s.resolve(resolution);
    let sends = 0;
    const send = async () => { sends++; };
    await executeOrderConfirm(s.options({ send }));
    assert.equal(s.state().currentId, undefined);
    assert.equal(s.state().unanswered, null);
    assert.match(s.state().message.text, /已核实/);
    await executeOrderConfirm(s.options({ send }));
    assert.equal(sends, 0);
  }
});

test('核对入口发现活动原号已消失时不会越过普通确认直接派发', async () => {
  const s = setup(), sends = [];
  const send = async requestId => { sends.push(requestId); throw new Error('reply lost'); };
  await executeOrderConfirm(s.options({ send }));
  const [original] = pendingTradeRequests(s.first.snapshot());
  s.setPreview('prev-2');
  await executeOrderConfirm(s.options({
    previewId: 'prev-2', send,
    tracker: {
      ...s.first,
      async submit(...args) {
        s.resolve(accepted({}));
        await s.first.recover(original);
        return s.first.submit(...args);
      },
    },
  }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.equal(s.confirms.length, 1);
  assert.match(s.state().message.text, /原请求状态已变化/);
});

test('明确复核期间待核对面板确认原号终态，先前的弹窗不能派发', async () => {
  const s = setup(), sends = [];
  const send = async requestId => { sends.push(requestId); throw new Error('reply lost'); };
  await executeOrderConfirm(s.options({ send }));
  const [original] = pendingTradeRequests(s.first.snapshot());
  s.setPreview('prev-2');
  const entered = Promise.withResolvers();
  const choice = Promise.withResolvers();
  const checking = executeOrderConfirm(s.options({
    previewId: 'prev-2', send,
    dialog: { ...s.dialog, async confirm() { entered.resolve(); return choice.promise; } },
  }));
  await entered.promise;
  s.resolve(accepted({}));
  await s.first.recover(original);
  choice.resolve(true);
  await checking;
  assert.deepEqual(sends, [executionId(1)]);
  assert.match(s.state().message.text, /原请求状态已变化/);
  assert.equal(s.state().currentId, 'prev-2');
});

test('存储正常返回空值或只剩部分记录时，再停仍按本页原号核对', async () => {
  for (const partial of [false, true]) {
    const s = setup(), sends = [];
    const other = { slot: 'other-stop', domain: 'execution', operation: 'stop', label: '另一笔停止', requestId: id(90) };
    s.seed(other);
    const stop = { slot: 'task:one:stop', domain: 'execution', operation: 'stop', label: '停止任务' };
    const send = async requestId => {
      sends.push(requestId);
      if (requestId === executionId(1)) throw new Error('stop reply lost');
      return { id: 'one' };
    };
    let matches = false, verified = 0;
    const opts = {
      allowUnstoredStop: true,
      replacePending: original => confirmPendingStop(s.dialog, original, async () => {
        assert.equal(s.reads.at(-1).requestId, executionId(1));
        verified++;
        return matches;
      }),
    };
    await assert.rejects(s.first.submit(stop, send, opts), TradeRequestPending);
    const original = s.persisted().find(record => record.requestId === executionId(1));
    assert.ok(original);

    if (partial) s.seed(other);
    else s.clearStored();
    assert.equal(s.first.has(stop.slot), true);
    assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [other, original]);
    await assert.rejects(s.first.submit(stop, send, opts), /当前目标已变化/);
    assert.equal(verified, 1);
    assert.deepEqual(sends, [executionId(1)]);
    assert.match(s.confirms.at(-1).text, new RegExp(executionId(1)));

    matches = true;
    assert.equal((await s.first.submit(stop, send, opts)).state, 'submitted');
    assert.equal(verified, 2);
    assert.deepEqual(sends, [executionId(1), executionId(2)]);
    const retained = { ...original, retained: true };
    assert.deepEqual(s.persisted(), [other, retained]);
    s.seed(other, original);
    assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [other, retained]);

    s.resolve(accepted({ id: 'one' }));
    await s.first.recover(original);
    s.seed(other, original, { ...stop, requestId: executionId(2) });
    assert.deepEqual(pendingTradeRequests(s.first.snapshot()), [other]);
    assert.deepEqual(s.persisted(), [other]);
    assert.deepEqual(sends, [executionId(1), executionId(2)]);
  }
});

test('面板权威确认并正常清理后，同一预览只显示原终态，新预览仍能提交', async () => {
  for (const outcome of [accepted({}), { state: 'rejected', code: 'precondition_failed' }]) {
    const s = setup(), sends = [];
    const send = async requestId => { sends.push(requestId); throw new Error('reply lost'); };
    await executeOrderConfirm(s.options({ send }));
    const [original] = pendingTradeRequests(s.first.snapshot());
    s.resolve(outcome);
    if (outcome.state === 'accepted') await s.first.recover(original);
    else await assert.rejects(s.first.recover(original), /已核实原请求被拒绝/);
    assert.deepEqual(s.persisted(), []);

    s.seed(original);
    assert.equal(s.first.snapshot(), null);
    assert.deepEqual(s.persisted(), []);
    assert.equal(s.state().currentId, 'prev-1');
    await executeOrderConfirm(s.options({ send }));
    assert.equal(s.state().currentId, undefined);
    assert.equal(s.state().unanswered, null);
    assert.match(s.state().message.text, outcome.state === 'accepted' ? /已核实受理/ : /已核实原请求被拒绝/);
    assert.deepEqual(sends, [executionId(1)]);
    assert.equal(s.confirms.length, 1);
    assert.equal(s.reads.length, 2);

    s.resolve({ state: 'unknown' });
    s.setPreview('prev-2');
    await executeOrderConfirm(s.options({ previewId: 'prev-2', send }));
    assert.deepEqual(sends, [executionId(1), executionId(2)]);
    assert.equal(s.confirms.at(-1).opts.confirmLabel, '确定发送');

    // An older page action with a stale preview must not replace the newer pending confirmation.
    s.setPreview('prev-1');
    await executeOrderConfirm(s.options({ send }));
    assert.equal(s.state().currentId, undefined);
    assert.deepEqual(sends, [executionId(1), executionId(2)]);
    assert.equal(s.confirms.length, 2);
    assert.equal(s.reads.length, 3);
    assert.deepEqual(pendingTradeRequests(s.first.snapshot()).map(record => record.target), ['prev-2']);
  }
});

test('原停发已受理且存储持续不可读，规则重新启用后可核对目标并再次停发', async () => {
  const s = setup(), sends = [], checks = [];
  const stop = { slot: 'native-stop:rule-one', target: 'rule-one:accounts', domain: 'execution',
    operation: 'native-stop', label: '停止原生规则' };
  let rule = { enabled: true, target: stop.target };
  const send = async requestId => {
    assert.deepEqual(rule, { enabled: true, target: stop.target });
    sends.push(requestId);
    rule.enabled = false;
    if (requestId === executionId(1)) {
      s.storageFailure('getItem', 'setItem', 'removeItem');
      s.resolve(accepted({ enabled: false }, 'native-rule'));
      throw new Error('first stop reply lost');
    }
    return { id: 'rule-one', enabled: false };
  };
  const opts = {
    allowUnstoredStop: true,
    replacePending: original => confirmPendingStop(s.dialog, original, async () => {
      checks.push({ ...rule });
      return rule.enabled && rule.target === stop.target;
    }),
  };

  const answer = await s.first.submit(stop, send, opts);
  assert.equal(answer.state, 'recovered');
  assert.equal(answer.acceptance.state, 'accepted');
  assert.equal(s.reads[0].requestId, executionId(1));
  assert.equal(s.first.snapshot(), null);
  await assert.rejects(s.first.submit(stop, send, opts), /当前目标已变化或已停止/);

  rule = { enabled: true, target: 'other-accounts' };
  await assert.rejects(s.first.submit(stop, send, opts), /当前目标已变化或已停止/);
  assert.deepEqual(sends, [executionId(1)]);

  rule = { enabled: true, target: stop.target };
  assert.equal((await s.first.submit(stop, send, opts)).state, 'submitted');
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
  assert.equal(checks.length, 3);
  assert.ok(s.confirms.every(call => call.text.includes(executionId(1)) && call.text.includes('已受理')));
  assert.equal(s.persisted()[0].requestId, executionId(1));

  s.storageFailure();
  assert.equal(s.first.snapshot(), null);
  assert.deepEqual(s.persisted(), []);
  assert.deepEqual(sends, [executionId(1), executionId(2)]);
});

test('语义不可能的确认成功正文由页面按原号核对', async () => {
  const invalid = [
    ['confirm', { accepted: false, job: { id: 'job' } }],
    ['confirm', { accepted: true, job: { id: '  ' } }],
    ['confirm-four-leg', { accepted: true, group: 'group', jobs: [{ id: 'job' }] }],
    ['confirm-four-leg', { accepted: true, group: 'group', jobs: [{ id: 'job' }, { id: 'job' }] }],
  ];
  for (const [operation, result] of invalid) {
    const s = setup(), sends = [];
    s.resolve(accepted({}));
    const send = async requestId => { sends.push(requestId); return result; };
    const formatAccepted = operation === 'confirm-four-leg' ? acceptedFourLegText : value => acceptedJobText(value, '已受理');
    await executeOrderConfirm(s.options({ operation, send, formatAccepted }));
    assert.deepEqual(sends, [executionId(1)]);
    assert.deepEqual(s.reads.map(call => [call.operation, call.requestId]), [[operation, executionId(1)]]);
    assert.match(s.state().message.text, /已核实受理 original/);
    assert.deepEqual(s.jobs, []);
    assert.equal(s.first.snapshot(), null);
  }
});

test('浏览器时钟快 30 秒时，执行器仍有效的预览可以正常确认及二次授权', async t => {
  const executorNow = Date.UTC(2026, 11, 4);
  const serverPreview = { expiresAt: executorNow + 10_000 };
  t.mock.method(Date, 'now', () => executorNow + 30_000);
  assert.ok(Date.now() > serverPreview.expiresAt);

  const initial = setup();
  await executeOrderConfirm(initial.options(serverPreview));
  assert.equal(initial.confirms[0].opts.confirmLabel, '确定发送');
  assert.equal(initial.jobs.length, 1);
  assert.equal(initial.state().message.tone, 'ok');

  const replacement = setup(), sends = [];
  const original = { ...transition, target: 'prev-old' };
  replacement.seed(original);
  await executeOrderConfirm(replacement.options({
    ...serverPreview,
    operation: 'confirm-four-leg',
    formatAccepted: acceptedFourLegText,
    onAccepted: result => replacement.jobs.push(...result.jobs),
    send: async requestId => {
      sends.push(requestId);
      return { accepted: true, group: 'group', jobs: [{ id: 'first' }, { id: 'second' }] };
    },
  }));
  assert.equal(replacement.confirms[0].opts.confirmLabel, '已核对，发送新预览');
  assert.deepEqual(sends, [executionId(1)]);
  assert.deepEqual(replacement.reads.map(read => read.requestId), [original.requestId]);
  assert.deepEqual(replacement.persisted(), [{ ...original, retained: true }]);
  assert.equal(replacement.jobs.length, 2);
});

test('执行器拒绝已过期的新预览，原号核对暂不可读时保留两笔编号', async () => {
  const s = setup(), sends = [];
  const original = { ...transition, target: 'prev-old' };
  s.seed(original);
  const send = async requestId => {
    sends.push(requestId);
    s.resolve({ state: 'unavailable' });
    throw new ApiError('预览已过期', 409, 'preview_invalid');
  };
  await executeOrderConfirm(s.options({ send }));
  assert.equal(s.state().unanswered, 'prev-1');
  assert.match(s.state().message.text, new RegExp(executionId(1)));
  assert.deepEqual(s.persisted().map(record => [record.requestId, !!record.retained]), [[id(90), true], [executionId(1), false]]);

  s.resolve({ state: 'rejected', code: 'precondition_failed' });
  await executeOrderConfirm(s.options({ send }));
  assert.deepEqual(sends, [executionId(1)]);
  assert.deepEqual(s.reads.map(read => read.requestId), [id(90), executionId(1), executionId(1)]);
  assert.equal(s.confirms.length, 1);
  assert.equal(s.state().currentId, undefined);
  assert.match(s.state().message.text, /已核实原请求被拒绝/);
  assert.deepEqual(s.persisted(), [{ ...original, retained: true }]);
});

test('Web P1-8：executeOrderPreview 同步占锁阻止双击并发，且在确认抢占后迟到预览不得覆写或解锁 busy', async () => {
  const controller = { busy: false, seq: 0 };
  let alive = true, formVersion = 0, busyState = false, preview = null, message = null;
  let calls = 0;
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  const runA = executeOrderPreview({
    controller, dialog: { isAlive: () => alive }, getFormVersion: () => formVersion,
    setBusy: v => { busyState = v; }, setPreview: v => { preview = v; }, setMessage: v => { message = v; },
    run: async () => { calls++; await firstGate; return { id: 'preview-A' }; },
  });
  // 双击：在首个预览尚未完成（甚至 React 尚未重渲染）时第二次调用被同步 busy 拦截
  await executeOrderPreview({
    controller, dialog: { isAlive: () => alive }, getFormVersion: () => formVersion,
    setBusy: v => { busyState = v; }, setPreview: v => { preview = v; }, setMessage: v => { message = v; },
    run: async () => { calls++; return { id: 'preview-B' }; },
  });
  assert.equal(calls, 1, '双击不得并发发出第二次预览');
  assert.equal(controller.busy, true);
  assert.equal(busyState, true);

  // 模拟确认已开始（递增 seq 并持有 busy）：即使旧预览此时返回，也不得覆写 preview 或把 busy 解锁为 false
  controller.seq++;
  controller.busy = true;
  busyState = true;
  preview = { id: 'active-confirm' };
  releaseFirst();
  await runA;
  assert.deepEqual(preview, { id: 'active-confirm' }, '迟到预览不得覆写确认态预览');
  assert.equal(controller.busy, true, '迟到预览不得解锁确认态 busy');
  assert.equal(busyState, true);

  // 确认结束后恢复空闲，表单修改期间返回的预览提示过期并正常解锁
  controller.busy = false;
  busyState = false;
  let releaseSecond;
  const secondGate = new Promise(resolve => { releaseSecond = resolve; });
  const runC = executeOrderPreview({
    controller, dialog: { isAlive: () => alive }, getFormVersion: () => formVersion,
    setBusy: v => { busyState = v; }, setPreview: v => { preview = v; }, setMessage: v => { message = v; },
    run: async () => { await secondGate; return { id: 'preview-C' }; },
  });
  formVersion++;
  releaseSecond();
  await runC;
  assert.equal(preview, null);
  assert.match(message.text, /表单在预览期间改过/);
  assert.equal(controller.busy, false, '表单改动后旧预览结束应正常解锁');
  assert.equal(busyState, false);
});
