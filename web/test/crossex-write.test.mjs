import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ApiError, writeTradeRequest } from '../src/api.ts';
import {
  confirmedDomainTrade, parsePendingTradeRequests, pendingTradeRequests, submitDomainTrade,
} from '../src/domain-trade-requests.ts';
import { createResourceStore } from '../src/live-resource.ts';
import { attachStepUpHost, cancelStepUp, clearStepUpToken, StepUpCancelledError, StepUpUnavailableError } from '../src/shared/step-up-client.ts';
import { domainOperationLabel } from '../src/shared/pending-trade-labels.ts';
import {
  classifyStepUpFailure, confirmedStepUpRefusal, createWriteReadFence, handleCrossExSendError, sealUnreachedStepUpRequest,
} from '../src/crossex/crossex-write.ts';
import { confirmedRefusal, refusalHint, STATE_PATH } from '../src/crossex/crossex-form.ts';
import { accountWindow } from '../src/crossex/crossex-display.ts';

function fakeEnv() {
  let now = 1000, hidden = false, online = true, nextId = 0;
  const timers = new Map();
  let wake = () => {};
  const env = {
    now: () => now,
    hidden: () => hidden,
    online: () => online,
    setTimer: (cb, ms) => { const id = ++nextId; timers.set(id, { at: now + ms, cb }); return id; },
    clearTimer: id => { timers.delete(id); },
    listen: fn => { wake = fn; return () => { wake = () => {}; }; },
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  return { env, settle, wake: () => wake() };
}

function browserStorageFixture(t) {
  const values = new Map();
  const keys = ['location', 'sessionStorage'];
  const originals = keys.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperties(globalThis, {
    location: { configurable: true, value: { pathname: '/crossex-' + crypto.randomUUID() } },
    sessionStorage: {
      configurable: true,
      value: {
        getItem: key => values.get(key) ?? null,
        setItem: (key, value) => values.set(key, value),
        removeItem: key => values.delete(key),
      },
    },
  });
  t.after(() => {
    clearStepUpToken();
    keys.forEach((key, index) => {
      if (originals[index]) Object.defineProperty(globalThis, key, originals[index]);
      else delete globalThis[key];
    });
  });
  return {
    pending: () => parsePendingTradeRequests(pendingTradeRequests('crossex')),
  };
}

test('P1-10: 写操作在途切换 history=0/1 时，latest.refresh 与写入栅栏共同阻止写前旧快照回灌 UI（L089）', async () => {
  const fake = fakeEnv();
  const store = createResourceStore(fake.env);
  const fence = createWriteReadFence();
  const p0 = STATE_PATH('BINANCE', false);
  const p1 = STATE_PATH('BINANCE', true);

  const inFlight = [];
  const fetchState = (path, signal) => new Promise((resolve, reject) => {
    const req = { path, aborted: false, resolve, reject };
    signal.addEventListener('abort', () => {
      req.aborted = true;
      reject(new DOMException('aborted', 'AbortError'));
    }, { once: true });
    inFlight.push(req);
  });

  let currentPath = p0;
  let currentSnap = null;
  const subscribe = path => {
    currentPath = path;
    return store.subscribe(
      path,
      { intervalMs: 2000, read: signal => fence.read(s => fetchState(path, s), signal) },
      snap => { currentSnap = snap; },
    );
  };
  const latest = {
    get path() { return currentPath; },
    refresh() { return store.refresh(currentPath); },
  };

  // 1) 初始在 history=0 读取 rev=10
  const leave0 = subscribe(p0);
  assert.equal(inFlight.length, 1);
  inFlight[0].resolve({ revision: 10, historyLoaded: false });
  await fake.settle();
  assert.equal(currentSnap.data.revision, 10);

  // 2) 写操作开始（如 3s 双读恢复），写期间展开历史切换 path -> history=1，新 path 发出写前 GET
  fence.bump();
  leave0();
  const leave1 = subscribe(p1);
  assert.equal(inFlight.length, 2);
  const preWriteHistoryGet = inFlight[1];
  assert.equal(preWriteHistoryGet.path, p1);

  // 3) 写操作完成：推进代次并刷新 latest.current.path（history=1），写前 GET 被中止且新 GET 拉取 rev=11
  fence.bump();
  const refreshDone = latest.refresh();
  assert.equal(preWriteHistoryGet.aborted, true, '写完成后必须中止新 path 上的写前在途 GET');
  assert.equal(inFlight.length, 3);
  assert.equal(inFlight[2].path, p1);
  // 即使迟到写前响应尝试 resolve，也不得污染状态
  preWriteHistoryGet.resolve({ revision: 10, historyLoaded: true });
  inFlight[2].resolve({ revision: 11, historyLoaded: true });
  await refreshDone;
  await fake.settle();
  assert.equal(currentSnap.data.revision, 11);
  assert.equal(currentSnap.data.historyLoaded, true);
  leave1();
});

test('P1-10: 写前 GET 未被中止且晚于写入返回（含反向完成顺序与瞬时读错）仍被栅栏作废并重读；401 与持续写入风暴有界退出', async () => {
  const fence = createWriteReadFence(2);
  const controller = new AbortController();

  // 场景 A：GET 在写前发起、写开始并结束后才返回旧值 -> 必须丢弃并重读新值
  let calls = 0;
  let releaseFirst;
  const readPromise = fence.read(async () => {
    calls++;
    if (calls === 1) {
      return await new Promise(resolve => { releaseFirst = resolve; });
    }
    return { revision: 20 };
  }, controller.signal);
  await Promise.resolve();
  assert.equal(calls, 1);
  fence.bump();
  fence.bump();
  releaseFirst({ revision: 19 });
  assert.deepEqual(await readPromise, { revision: 20 });
  assert.equal(calls, 2);

  // 场景 B：写前 GET 遇瞬时 503 且期间发生写入 -> 自动重读；但 401 必须立即上抛不重试
  let failCalls = 0;
  const retryAfterTransient = fence.read(async () => {
    failCalls++;
    if (failCalls === 1) {
      fence.bump();
      throw new ApiError('transient', 503);
    }
    return { revision: 21 };
  }, controller.signal);
  assert.deepEqual(await retryAfterTransient, { revision: 21 });
  assert.equal(failCalls, 2);

  let authCalls = 0;
  await assert.rejects(
    fence.read(async () => {
      authCalls++;
      fence.bump();
      throw new ApiError('expired', 401);
    }, controller.signal),
    err => err instanceof ApiError && err.status === 401,
  );
  assert.equal(authCalls, 1);

  // 场景 C：持续写入冲突达最大重试上限时报错退出，绝不静默返回写前旧快照
  let stormCalls = 0;
  await assert.rejects(
    fence.read(async () => {
      stormCalls++;
      fence.bump();
      return { revision: stormCalls };
    }, controller.signal),
    /状态持续更新/,
  );
  assert.equal(stormCalls, 3);
});

test('CrossEx 账本竞争不延长账户 6 秒时效，首读也有上限，错误和身份变化不沿用现场', () => {
  const changing = '任务或账户正在变化，等待最新现场';
  const fresh = { now: 8000, bindingVersion: 'b', sessionScope: 's', account: { at: 7000 }, accountError: null };
  const race = { ...fresh, account: null, accountError: changing, historyError: changing };
  const first = accountWindow(null, fresh, 'pair', 10000);
  assert.equal(first.until, 15000);
  const updating = accountWindow(first, race, 'pair', 12000);
  assert.equal(updating.until, 15000);
  assert.equal(updating.changing, true);
  assert.equal(accountWindow(updating, race, 'pair', 16000).until, 15000);
  assert.equal(accountWindow(null, race, 'pair', 16000).until, 22000);
  assert.equal(accountWindow(updating, race, 'other', 16000).until, 22000);
  assert.equal(accountWindow(updating, { ...race, sessionScope: 'new' }, 'pair', 16000).until, 22000);
  assert.equal(accountWindow(updating, { ...race, bindingVersion: 'new' }, 'pair', 16000).until, 22000);
  for (const accountError of ['账户现场已过期，请刷新', changing + '，身份冲突', '读取失败']) {
    assert.equal(accountWindow(updating, { ...race, accountError }, 'pair', 13000).changing, false);
  }
  assert.equal(accountWindow(updating, { ...race, historyError: '授权失效' }, 'pair', 13000).changing, false);
});

test('CrossEx 普通写入与急停共用读取代次，重读途中切组或失权不再接收旧现场', async () => {
  for (const outcome of ['ready', 'switch', 'denied']) {
    const fence = createWriteReadFence();
    const controller = new AbortController();
    const epochs = [];
    const result = fence.read(async signal => {
      assert.equal(signal, controller.signal);
      const epoch = fence.epoch();
      epochs.push(epoch);
      if (epoch === 0) fence.bump();
      if (epoch === 1) {
        fence.bump();
        if (outcome === 'switch') controller.abort();
        if (outcome === 'denied') throw new ApiError('只读限制', 403);
      }
      return epoch;
    }, controller.signal);
    if (outcome === 'ready') assert.equal(await result, 2);
    else if (outcome === 'switch') await assert.rejects(result, { name: 'AbortError' });
    else await assert.rejects(result, { status: 403 });
    assert.deepEqual(epochs, outcome === 'ready' ? [0, 1, 2] : [0, 1]);
  }
});

test('P1-11: Step-Up 弹窗取消经 /api/crossex/seal 原子封存不自锁，透传取消原因且立即可再次提交', async t => {
  const storage = browserStorageFixture(t);
  const scope = 'a'.repeat(64);
  const sealed = new Map();
  let requireStepUp = true;
  const posts = [], seals = [];

  const detachHost = attachStepUpHost(prompt => {
    if (prompt) queueMicrotask(() => cancelStepUp(undefined, prompt.id));
  });
  t.after(detachHost);

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/trade-requests/v1/write/crossex/start' && method === 'POST') {
      const body = JSON.parse(init.body);
      posts.push(body);
      if (requireStepUp) {
        return Response.json({
          code: 'step_up_required',
          category: 'live_start',
          label: '开实盘 / 确认实盘下单',
          methods: ['totp', 'password'],
          message: '高危操作「开实盘 / 确认实盘下单」需要二次校验',
        }, { status: 403 });
      }
      return Response.json({ message: '已受理，将在每批发送前重新核对', jobId: 'job-1' });
    }
    if (url === '/api/crossex/seal' && method === 'POST') {
      const body = JSON.parse(init.body);
      seals.push(body);
      sealed.set(body.requestId, 'rejected');
      return Response.json({ state: 'rejected' });
    }
    if (url.startsWith('/api/trade-requests/v1/status?')) {
      const params = Object.fromEntries(new URL(url, 'http://test.invalid').searchParams);
      const state = sealed.get(params.requestId) ?? 'unknown';
      return Response.json({ version: 1, ...params, state, ...(state === 'rejected' ? { code: 'precondition_failed' } : {}) });
    }
    throw new Error('unexpected fetch: ' + method + ' ' + url);
  });

  async function runWrite(operation = 'start', body = { previewId: 'p1' }) {
    let sent = '', hint, stepUp;
    const send = async requestId => {
      sent = requestId;
      try {
        return await writeTradeRequest(`/api/crossex/${operation}`, { ...body, requestId, sessionScope: scope, confirm: true }, { timeoutMs: 5000 });
      } catch (error) {
        const failure = classifyStepUpFailure(error);
        if (failure) {
          stepUp = failure;
          await sealUnreachedStepUpRequest({
            operation, requestId, sessionScope: scope, isCurrentSession: () => true, onExpired() {},
          });
          throw new Error(failure.message);
        }
        if (error instanceof ApiError) hint = refusalHint(error.status, error.code, error.message);
        throw new Error('等待核对原请求');
      }
    };
    try {
      return await submitDomainTrade('crossex', operation, send, {
        accepts: v => typeof v?.message === 'string' && !!v.message,
        sessionScope: scope,
      });
    } catch (error) {
      const stepUpMsg = confirmedStepUpRefusal(sent, stepUp, error);
      if (stepUpMsg) throw new Error(stepUpMsg);
      const refMsg = confirmedRefusal(sent, hint, error);
      if (refMsg) throw new Error(refMsg);
      throw error;
    }
  }

  // 1) 取消弹窗：调用 /api/crossex/seal 原子封存，清理 sessionStorage 并透传取消原因
  await assert.rejects(
    runWrite(),
    err => /已取消高危操作二次校验/.test(err.message) && /已封存，未派发/.test(err.message),
  );
  assert.equal(posts.length, 1);
  assert.equal(seals.length, 1);
  assert.equal(seals[0].requestId, posts[0].requestId);
  assert.equal(seals[0].operation, 'start');
  assert.equal(seals[0].confirm, true);
  assert.deepEqual(storage.pending(), [], '取消 Step-Up 后原号已原子封存清理，不得自锁 sessionStorage');

  // 2) 立即重试同一操作：不再被旧号阻断，可正常提交成功
  requireStepUp = false;
  const ok = await runWrite();
  assert.equal(ok.state, 'submitted');
  assert.equal(posts.length, 2);
  assert.notEqual(posts[1].requestId, posts[0].requestId);
  assert.deepEqual(storage.pending(), []);
});

test('P1-11: 不可恢复 403 step_up_required（totp.json fail-closed）透传真实原因且不自锁；已受理不误清；seal 失败保原号', async t => {
  const storage = browserStorageFixture(t);
  const scope = 'b'.repeat(64);
  const totpMsg = '高危操作「调整杠杆」已被拒绝：totp.json 状态异常（权限过宽），请先在服务器核查文件权限或移除损坏文件';

  // 1) methods: [] -> 不可恢复 403，经 seal 原子封存并透传 totp.json 原因
  let sealMode = 'rejected';
  let expiredCalls = 0;
  let promptOpened = false;
  const detachHost = attachStepUpHost(prompt => { if (prompt) promptOpened = true; });
  t.after(detachHost);

  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === '/api/trade-requests/v1/write/crossex/leverage' && method === 'POST') {
      return Response.json({
        code: 'step_up_required', category: 'leverage', label: '调整杠杆', methods: [], message: totpMsg,
      }, { status: 403 });
    }
    if (url === '/api/crossex/seal' && method === 'POST') {
      if (sealMode === 'rejected') return Response.json({ state: 'rejected' });
      if (sealMode === 'accepted') return Response.json({ state: 'accepted' });
      if (sealMode === 'busy') return Response.json({ code: 'precondition_failed', message: '原请求仍在处理中，暂不能封存' }, { status: 409 });
      if (sealMode === '401') return Response.json({ code: 'unauthorized', message: '登录已过期' }, { status: 401 });
      return Response.json({ message: 'err' }, { status: 503 });
    }
    if (url.startsWith('/api/trade-requests/v1/status?')) {
      const params = Object.fromEntries(new URL(url, 'http://test.invalid').searchParams);
      if (sealMode === 'rejected') return Response.json({ version: 1, ...params, state: 'rejected', code: 'precondition_failed' });
      if (sealMode === 'accepted') {
        return Response.json({
          version: 1, ...params, state: 'accepted',
          receipt: { acceptedAt: 1, reference: { kind: 'crossex', id: params.requestId } },
          result: { state: 'available', value: { message: 'ok' } },
        });
      }
      return Response.json({ version: 1, ...params, state: 'unknown' });
    }
    throw new Error('unexpected fetch: ' + method + ' ' + url);
  });

  async function runLeverage() {
    let sent = '', stepUp;
    const send = async requestId => {
      sent = requestId;
      try {
        return await writeTradeRequest('/api/crossex/leverage', { venue: 'GATE', leverage: '10', requestId, sessionScope: scope, confirm: true });
      } catch (error) {
        const failure = classifyStepUpFailure(error);
        if (failure) {
          stepUp = failure;
          await sealUnreachedStepUpRequest({
            operation: 'leverage', requestId, sessionScope: scope,
            isCurrentSession: () => true, onExpired: () => { expiredCalls++; },
          });
          throw new Error(failure.message);
        }
        throw new Error('等待核对原请求');
      }
    };
    try {
      return await submitDomainTrade('crossex', 'leverage', send, {
        accepts: v => typeof v?.message === 'string' && !!v.message,
        sessionScope: scope,
      });
    } catch (error) {
      const stepUpMsg = confirmedStepUpRefusal(sent, stepUp, error);
      if (stepUpMsg) throw new Error(stepUpMsg);
      throw error;
    }
  }

  await assert.rejects(runLeverage(), err => err.message.includes('totp.json 状态异常（权限过宽）') && err.message.includes('已封存，未派发'));
  assert.equal(promptOpened, false, 'methods: [] 不可弹出死循环校验窗');
  assert.deepEqual(storage.pending(), []);

  // 2) 防误清边界（L204）：若原请求实际上已被执行器受理，seal 返回 accepted，必须恢复为 recovered 绝不伪报拒绝
  sealMode = 'accepted';
  const recovered = await runLeverage();
  assert.equal(recovered.state, 'recovered');
  assert.match(confirmedDomainTrade(recovered.requestId), /核实受理/);
  assert.deepEqual(storage.pending(), []);

  // 3) 失败路径：seal 遇 409「仍在处理中」时必须保留原号在 sessionStorage，且透传真实 Step-Up 原因
  sealMode = 'busy';
  await assert.rejects(
    runLeverage(),
    err => err.message.includes('仍在核对原请求') && err.message.includes('totp.json 状态异常'),
  );
  assert.equal(storage.pending().length, 1, '封存失败时必须保留原号');

  // 4) seal 遇 401 时必须触发 onExpired 并返回 failed
  const r401 = await sealUnreachedStepUpRequest({
    operation: 'leverage',
    requestId: crypto.randomUUID(),
    sessionScope: scope,
    isCurrentSession: () => true,
    onExpired: () => { expiredCalls++; },
    postSeal: async () => { throw new ApiError('expired', 401); },
  });
  assert.equal(r401, 'failed');
  assert.equal(expiredCalls, 1);

  // 5) classifyStepUpFailure 负例：普通 403/409/网络错误不得误归类为 Step-Up，避免误调 /api/crossex/seal
  assert.equal(classifyStepUpFailure(new ApiError('csrf', 403, 'csrf')), null);
  assert.equal(classifyStepUpFailure(new ApiError('conflict', 409, 'precondition_failed')), null);
  assert.equal(classifyStepUpFailure(new Error('network down')), null);
  assert.equal(classifyStepUpFailure(new StepUpCancelledError()).kind, 'cancelled');
});

test('P1-10/P2-6/P2-7 源码契约：use-crossex 使用 latest.current.refresh/path 与 serverNow()，DomainTradeRecovery 含 balance', () => {
  const useCrossExSrc = [
    'use-crossex', 'use-crossex-read', 'use-crossex-drafts', 'use-crossex-session',
    'order-commands', 'portfolio-commands', 'risk-commands', 'task-commands',
  ].map(file => readFileSync(join(import.meta.dirname, '../src/crossex', file + '.ts'), 'utf8')).join('\n');
  assert.match(useCrossExSrc, /const \{ view, commands \} = useCrossExSession\(/);
  for (const group of ['order', 'portfolio', 'risk', 'task']) {
    assert.ok(useCrossExSrc.includes('...' + group + 'Commands(commands)'));
  }
  assert.match(useCrossExSrc, /const currentView\s*=\s*\{[^}]*rebalancePreview: liveRebalancePreview,[^}]*serverNow,\s*path,\s*refresh\s*\}/);
  assert.match(useCrossExSrc, /const latest = useRef\(currentView\);\s*latest\.current = currentView;/);
  assert.match(useCrossExSrc, /await latest\.current\.refresh\(\)/);
  assert.match(useCrossExSrc, /api<State>\(latest\.current\.path\)/);
  assert.doesNotMatch(useCrossExSrc, /current\.now\b/, '回调中不得再混用 1s 粗时钟 current.now');
  assert.doesNotMatch(useCrossExSrc, /canArchiveMissing\(state,\s*now\)/, 'archive-missing 须用 serverNow()');
  assert.doesNotMatch(useCrossExSrc, /resumeScope\(state,\s*now\)/, 'resume 须用 serverNow()');
  assert.doesNotMatch(useCrossExSrc, /resumeHedgeScope\(state,\s*now\)/, 'resume-hedge 须用 serverNow()');
  assert.doesNotMatch(useCrossExSrc, /await refresh\(\);/, 'write()/seal() 不得调用旧闭包 refresh()');
  assert.doesNotMatch(useCrossExSrc, /api<State>\(path\)/, 'ScopedTradeStop.current 不得绑定旧闭包 path');

  const recoverySrc = readFileSync(join(import.meta.dirname, '../src/DomainTradeRecovery.tsx'), 'utf8');
  assert.match(recoverySrc, /domainOperationLabel\(/, 'DomainTradeRecovery 须统一委托 domainOperationLabel 单一真源（#85 P2-6）');
  assert.doesNotMatch(recoverySrc, /const DOMAIN_OPERATIONS\b/, 'DomainTradeRecovery 不得维护重复操作名映射');
  assert.equal(domainOperationLabel('crossex', 'balance'), '一键平衡');
});

test('#85 P1-3 / P1-4: CrossEx handleCrossExSendError 原样传播 401/403(csrf|read_only)/StepUp*，seal 失败也不锁本地槽位', async t => {
  const storage = browserStorageFixture(t);
  const scope = 'd'.repeat(64);
  let statusCalls = 0;
  let expiredCalls = 0;

  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    if (url.startsWith('/api/trade-requests/v1/status?')) {
      statusCalls++;
      return Response.json({ version: 1, state: 'unavailable' });
    }
    throw new Error('unexpected fetch: ' + url);
  });

  const preDispatchErrors = [
    new ApiError('登录会话已过期', 401, 'unauthorized'),
    new ApiError('CSRF 校验失败', 403, 'csrf'),
    new ApiError('当前为只读令牌', 403, 'read_only'),
    new StepUpCancelledError('已取消高危操作二次校验'),
    new StepUpUnavailableError('二次校验弹窗渲染异常'),
    new ApiError('需要二次校验', 403, 'step_up_required', { methods: [] }),
  ];

  for (const simulatedError of preDispatchErrors) {
    let capturedStepUp;
    await assert.rejects(
      submitDomainTrade('crossex', 'start', async requestId => {
        return await handleCrossExSendError({
          error: simulatedError,
          operation: 'start',
          requestId,
          sessionScope: scope,
          isCurrentSession: () => true,
          onExpired: () => { expiredCalls++; },
          onStepUp: f => { capturedStepUp = f; },
          onRefusalHint: () => {},
          // 模拟 seal 失败（网络断连/503）：仍不得将前置门禁错误吞成普通 Error 导致槽位自锁
          postSeal: async () => { throw new Error('seal network down'); },
        });
      }, { accepts: () => true, sessionScope: scope }),
      caught => caught === simulatedError,
      `前置拒绝 ${simulatedError.message} 须原样透传给 submitDomainTrade`,
    );
    assert.deepEqual(storage.pending(), [], `命中 ${simulatedError.message} 后不得滞留本地槽位`);
    if (simulatedError instanceof StepUpUnavailableError) {
      assert.equal(capturedStepUp?.kind, 'unavailable');
    }
  }
  assert.equal(expiredCalls, 1, '仅 401 触发 onExpired');
  assert.equal(statusCalls, 0, '前置拒单不得无谓查询 /api/trade-requests/v1/status');

  // 若 /api/crossex/seal 返回 accepted，则仍走领域恢复确保不误弃已受理原请求（L204）
  let acceptedId = '';
  t.mock.method(globalThis, 'fetch', async input => {
    const url = String(input);
    if (url.startsWith('/api/trade-requests/v1/status?')) {
      const params = Object.fromEntries(new URL(url, 'http://test.invalid').searchParams);
      return Response.json({
        version: 1, ...params, state: 'accepted',
        receipt: { acceptedAt: 1, reference: { kind: 'crossex', id: params.requestId } },
        result: { state: 'available', value: { message: 'ok' } },
      });
    }
    throw new Error('unexpected fetch: ' + url);
  });
  const recovered = await submitDomainTrade('crossex', 'start', async requestId => {
    acceptedId = requestId;
    return await handleCrossExSendError({
      error: new StepUpCancelledError(),
      operation: 'start',
      requestId,
      sessionScope: scope,
      isCurrentSession: () => true,
      onExpired: () => {},
      onStepUp: () => {},
      onRefusalHint: () => {},
      postSeal: async () => ({ state: 'accepted' }),
    });
  }, { accepts: () => true, sessionScope: scope });
  assert.deepEqual(recovered, { state: 'recovered', requestId: acceptedId });
  assert.deepEqual(storage.pending(), []);
});
