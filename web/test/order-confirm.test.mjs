import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api.ts';
import { acceptedFourLegText, acceptedJobText, confirmPendingStop, executeOrderConfirm, leaveOrderPreview } from '../src/order-confirm.ts';
import { createTradeRequestTracker, pendingTradeRequests, TradeRequestPending } from '../src/trade-request-client.ts';

const id = number => `12345678-0000-0000-0000-${String(number).padStart(12, '0')}`;
const accepted = (value, kind = 'job') => ({
  state: 'accepted', receipt: { acceptedAt: 123, reference: { kind, id: 'original' } }, result: { state: 'available', value },
});

function setup({ previewId = 'prev-1', confirmAnswer = true } = {}) {
  let busy = false, currentId = previewId, unanswered = null, message = null, alive = true, seq = 0;
  let resolution = { state: 'unknown' };
  const jobs = [], confirms = [], reads = [];
  const items = new Map();
  const storage = () => ({ getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, value), removeItem: key => items.delete(key) });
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
    setBusy: value => { busy = value; },
    setPreview: value => { currentId = value; },
    setAlive: value => { alive = value; },
    state: () => ({ busy, currentId, unanswered, message }),
    options: (overrides = {}) => ({
      previewId, expiresAt: Date.now() + 60_000,
      confirmText: '确认发送测试单', confirmTitle: '确认实盘执行',
      dialog, slot: 'oil-confirm', label: '原油确认', operation: 'confirm', tracker: first,
      isBusy: () => busy, setBusy: next => { busy = next; }, currentPreviewId: () => currentId,
      send: async requestId => ({ duplicate: false, job: { id: `job-${requestId}`, status: 'accepted' } }),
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
  assert.deepEqual(sends, [id(1)]);
  assert.equal(s.state().unanswered, 'prev-1');
  assert.match(s.state().message.text, /无法确认受理结果/);
  const refreshed = s.tracker();
  s.resolve({ state: 'unavailable' });
  await executeOrderConfirm(s.options({ tracker: refreshed, send }));
  assert.match(s.state().message.text, /暂不可读/);
  assert.equal(s.confirms.length, 1, '重复点击只查询，不打开发送确认');
  const [record] = pendingTradeRequests(refreshed.snapshot());
  assert.equal(record.requestId, id(1));
  s.resolve(accepted({ status: 'running' }));
  await executeOrderConfirm(s.options({ tracker: refreshed, send }));
  assert.deepEqual(sends, [id(1)]);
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
    assert.deepEqual(sends, [id(1)]);
    assert.equal(s.reads[0].requestId, id(1));
    assert.equal(s.state().unanswered, 'prev-1');
    assert.equal(pendingTradeRequests(s.first.snapshot())[0].requestId, id(1));
    s.resolve(accepted({ status: 'running' }));
    await executeOrderConfirm(s.options({ tracker: s.tracker(), send }));
    assert.deepEqual(sends, [id(1)]);
    assert.match(s.state().message.text, /已核实受理/);
  }
  const s = setup();
  await executeOrderConfirm(s.options({ send: async () => ({ job: null }) }));
  assert.equal(s.state().unanswered, 'prev-1');
  assert.equal(s.reads[0].requestId, id(1));
  assert.throws(() => acceptedJobText({}, '已受理'), /确认响应缺少任务编号/);
  assert.throws(() => acceptedFourLegText({ group: 'group', jobs: [] }), /确认响应缺少四腿任务编号/);
  assert.match(acceptedFourLegText({ group: 'group12345', jobs: [{ id: 'aaaa1111' }, { id: 'bbbb2222' }] }), /四腿组 group123，任务 aaaa1111、bbbb2222/);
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

test('ASTER 只在确认已受理且仍在核对归属时按原号继续，未知绝不发送', async () => {
  const s = setup(), scope = { slot: 'pair-enabled', label: '启用配对', domain: 'aster', operation: 'transfer-switch' };
  const sent = [];
  await assert.rejects(s.first.submit(scope, async number => { sent.push(number); throw new Error('连接中断'); }), TradeRequestPending);
  await assert.rejects(s.tracker().submit(scope, async number => { sent.push(number); }, { continueTransferCheck: true }), TradeRequestPending);
  s.resolve(accepted({ phase: 'checking' }, 'transfer-pair'));
  const record = pendingTradeRequests(s.first.snapshot())[0];
  await s.first.recover(record);
  assert.equal(pendingTradeRequests(s.first.snapshot()).length, 1);
  await s.tracker().submit(scope, async number => { sent.push(number); return { enabled: true }; }, { continueTransferCheck: true });
  assert.deepEqual(sent, [id(1), id(1)]);
  assert.equal(s.first.snapshot(), null);
});

test('原号查到权威拒绝才把曾经掉答的记录清除，第二次点击不提交', async () => {
  const s = setup(), sends = [];
  const send = async number => { sends.push(number); throw new Error('连接中断'); };
  await executeOrderConfirm(s.options({ send }));
  assert.equal(pendingTradeRequests(s.first.snapshot()).length, 1);
  s.resolve({ state: 'rejected', code: 'precondition_failed' });
  await executeOrderConfirm(s.options({ tracker: s.tracker(), send }));
  assert.deepEqual(sends, [id(1)]);
  assert.equal(s.first.snapshot(), null);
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
  assert.equal(pendingTradeRequests(tracker.snapshot())[0].requestId, id(1));
  await assert.rejects(tracker.submit(stop, send, { allowUnstoredStop: true }), TradeRequestPending);
  assert.deepEqual(sends, [id(1)]);
});

test('首个停发未抵达时，刷新后只在用户确认并核对当前目标后再停，原号继续可查', async () => {
  const s = setup(), sends = [];
  const stop = { slot: 'task:one:stop', domain: 'execution', operation: 'stop', label: '停止任务' };
  const send = async number => {
    sends.push(number);
    if (number === id(1)) throw new Error('未送达');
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
  assert.deepEqual(sends, [id(1)]);
  valid = true;
  assert.equal((await refreshed.submit(stop, send, options)).state, 'submitted');
  assert.deepEqual(sends, [id(1), id(2)]);
  const [original] = pendingTradeRequests(refreshed.snapshot());
  assert.deepEqual(original, { ...stop, requestId: id(1), retained: true });
  await assert.rejects(refreshed.recover(original), TradeRequestPending);
  assert.equal(s.reads.at(-1).requestId, id(1));
});

test('同一预览的未知结果只查原号，明确核对后可发送新的四腿预览并保留原双腿编号', async () => {
  const s = setup(), sends = [];
  const lost = async request => { sends.push(request); throw new Error('未送达'); };
  await executeOrderConfirm(s.options({ send: lost }));
  await executeOrderConfirm(s.options({ tracker: s.tracker(), send: lost }));
  assert.deepEqual(sends, [id(1)]);
  assert.equal(s.confirms.length, 1);
  s.setPreview('prev-2');
  const four = { previewId: 'prev-2', operation: 'confirm-four-leg', tracker: s.tracker() };
  await executeOrderConfirm(s.options({ ...four, expiresAt: Date.now() - 1, send: lost }));
  assert.deepEqual(sends, [id(1)]);
  assert.match(s.state().message.text, /新预览已到期/);
  await executeOrderConfirm(s.options({ ...four, send: async number => {
    sends.push(number);
    return { job: { id: 'new-job', status: 'accepted' } };
  } }));
  assert.deepEqual(sends, [id(1), id(2)]);
  assert.equal(s.confirms.at(-1).opts.confirmLabel, '已核对，发送新预览');
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()).map(({ requestId, target, operation, retained }) => ({ requestId, target, operation, retained })),
    [{ requestId: id(1), target: 'prev-1', operation: 'confirm', retained: true }]);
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
