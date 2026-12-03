import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../src/api.ts';
import { acceptedFourLegText, acceptedJobText, confirmRefused, executeOrderConfirm, leaveOrderPreview } from '../src/order-confirm.ts';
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
      previewId,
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

test('明确的首次拒绝清理记录，伪成功和冲突改走原号查询', async () => {
  const s = setup(), sends = [];
  await executeOrderConfirm(s.options({ send: async number => { sends.push(number); throw new ApiError('被锁定', 409, 'symbol_locked'); } }));
  assert.equal(s.first.snapshot(), null);
  assert.match(s.state().message.text, /被锁定/);
  await executeOrderConfirm(s.options({ send: async number => { sends.push(number); return { job: null }; } }));
  assert.equal(s.state().unanswered, 'prev-1');
  assert.deepEqual(sends, [id(1), id(2)]);
  assert.equal(confirmRefused(new ApiError('reused', 409, 'request_reused')), false);
  assert.equal(confirmRefused(new ApiError('proxy conflict', 409)), false);
  assert.equal(confirmRefused(new ApiError('session lost', 401, 'session')), false);
  assert.deepEqual(pendingTradeRequests(s.first.snapshot()).map(record => record.requestId), [id(2)]);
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
