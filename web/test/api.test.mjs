import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError, writeTradeRequest } from '../src/api.ts';
import {
  attachStepUpHost, cancelStepUp, completeStepUp, createStepUpClient, invalidateStepUpSession,
  readPreferredStepUpMethod, resolveInitialStepUpMethod, savePreferredStepUpMethod, setStepUpToken,
  STEP_UP_METHOD_PREF_KEY,
} from '../src/shared/step-up-client.ts';
import {
  notifyTradingModeCleared, notifyTradingModeIssued, subscribeTradingModeSync,
} from '../src/shared/trading-mode-state.ts';

test('统一 trade 范围从交易、调杠杆和改策略入口均只验证一次，敏感操作不附带 trade 令牌', async t => {
  const control = '/api/trade-requests/v1/write/crossex/control';
  const cases = [
    ['/api/crossex/start', {}],
    ['/api/trade-requests/v1/write/crossex/leverage', {}],
    [control, { action: 'edit-plan' }],
    ['/api/crossex/rebalance-config', {}],
  ];
  const prompts = [];
  const detach = attachStepUpHost(prompt => {
    if (!prompt) return;
    prompts.push(prompt);
    queueMicrotask(() => completeStepUp({ token: 'trade-token', expiresAt: Date.now() + 300_000, method: 'password' }, prompt.id));
  });
  t.after(() => { detach(); invalidateStepUpSession(); });
  for (const first of cases) {
    invalidateStepUpSession();
    prompts.length = 0;
    const writes = [];
    await withFetch(async (url, init) => {
      const token = init.headers['x-pa-stepup-token'];
      writes.push([url, init.body, token]);
      if (writes.length === 1) return Response.json({ code: 'step_up_required', scope: 'trade', methods: ['password'] }, { status: 403 });
      return Response.json({ ok: true });
    }, async () => {
      for (const [url, input] of [first, ...cases]) {
        await api(url, { body: { ...input, requestId: 'r-' + writes.length } });
        assert.equal(writes.at(-1)[2], 'trade-token');
      }
      assert.deepEqual(writes[0].slice(0, 2), writes[1].slice(0, 2));
      assert.equal(writes[0][2], undefined);
      assert.equal(writes.length, cases.length + 2);
      assert.deepEqual(prompts.map(p => p.scope), ['trade']);
      for (const url of [control, '/api/crossex/settle-leverage', '/api/crossex/portfolio', '/api/risk/l205/quotas',
        '/api/crossex/setup', '/api/security/settings', '/api/update/apply', '/api/apyx/flash-loop/config', '/api/mev/settings']) {
        await api(url, { body: { action: 'handoff', requestId: 'r-' + writes.length } });
        assert.equal(writes.at(-1)[2], undefined, url);
      }
      await api('/api/security/trading-mode/exit', { body: {} });
      for (const [url, input] of cases) {
        await api(url, { body: { ...input, requestId: 'after-exit' } });
        assert.equal(writes.at(-1)[2], undefined);
      }
    });
  }
});

test('校验方式偏好仅存非敏感页签且严格服从服务端 methods 限制，异常存储安全降级', () => {
  const map = new Map();
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
  assert.equal(readPreferredStepUpMethod(storage), null);
  assert.equal(resolveInitialStepUpMethod(['totp', 'password'], readPreferredStepUpMethod(storage)), 'totp');
  savePreferredStepUpMethod('password', storage);
  assert.equal(map.get(STEP_UP_METHOD_PREF_KEY), 'password');
  assert.equal(resolveInitialStepUpMethod(['totp', 'password'], readPreferredStepUpMethod(storage)), 'password');
  assert.equal(resolveInitialStepUpMethod(['totp'], readPreferredStepUpMethod(storage)), 'totp', '单因子 TOTP 必须忽略密码偏好');
  assert.equal(map.get(STEP_UP_METHOD_PREF_KEY), 'password', '单因子限制不得覆盖既有密码偏好');
  map.set(STEP_UP_METHOD_PREF_KEY, 'invalid-value');
  assert.equal(readPreferredStepUpMethod(storage), null);
  const broken = {
    getItem() { throw new Error('blocked'); },
    setItem() { throw new Error('blocked'); },
  };
  assert.equal(readPreferredStepUpMethod(broken), null);
  assert.doesNotThrow(() => savePreferredStepUpMethod('password', broken));
});

test('P1-F4: 策略/2FA 变更经弹窗等待且期间收到跨标签同步后，成功重放仍广播清除交易模式；退出并发重开不误清', async t => {
  const events = [];
  const off = subscribeTradingModeSync(event => events.push(event));
  const detach = attachStepUpHost(prompt => {
    if (!prompt) return;
    queueMicrotask(() => {
      // 模拟用户在 StepUpModal 输入验证码期间，另一标签开启了交易模式导致本页 revision 推进
      notifyTradingModeIssued(Date.now() + 86_400_000);
      completeStepUp({ token: 'totp-once', expiresAt: Date.now() + 60_000, method: 'totp' }, prompt.id);
    });
  });
  t.after(() => { off(); detach(); invalidateStepUpSession(); });

  let disableCalls = 0;
  await withFetch(async (url, init) => {
    if (url === '/api/security/totp/disable') {
      disableCalls += 1;
      if (disableCalls === 1) {
        return Response.json({ code: 'step_up_required', scope: 'disable', methods: ['totp'] }, { status: 403 });
      }
      assert.equal(init.headers['x-pa-stepup-token'], 'totp-once');
      return Response.json({ disabled: true });
    }
    return Response.json({ ok: true });
  }, async () => {
    await api('/api/security/totp/disable', { body: {} });
  });
  assert.equal(events.at(-1)?.kind, 'cleared', '全局策略/2FA 变更重放成功后必须无条件广播清除交易模式');

  // 并发竞态：退出交易模式请求在途期间本页开启新一轮交易模式，迟到的退出 200 不得误清新一轮
  events.length = 0;
  const pendingExit = Promise.withResolvers();
  await withFetch(async url => {
    if (url === '/api/security/trading-mode/exit') return pendingExit.promise;
    return Response.json({ ok: true });
  }, async () => {
    const exiting = api('/api/security/trading-mode/exit', { body: {} });
    notifyTradingModeIssued(Date.now() + 86_400_000);
    pendingExit.resolve(Response.json({ active: false }));
    await exiting;
  });
  assert.equal(events.at(-1)?.kind, 'issued', '在途退出回执晚于新一轮开启时不得覆盖 cleared');

  // 500 trading_mode_exit_not_persisted：既同步清本地态，又抛出 ApiError 供顶栏向用户告警
  events.length = 0;
  await withFetch(async () => Response.json(
    { code: 'trading_mode_exit_not_persisted', message: '安全库只读，未能清理持久化记录' },
    { status: 500 },
  ), async () => {
    await assert.rejects(
      api('/api/security/trading-mode/exit', { body: {} }),
      err => err instanceof ApiError && err.status === 500 && err.code === 'trading_mode_exit_not_persisted',
    );
  });
  assert.equal(events.at(-1)?.kind, 'cleared', 'trading_mode_exit_not_persisted 须同步清本地状态');
  notifyTradingModeCleared();
});

test('交易模式验证后迟到的同档挑战按原编号复核一次，人工交接仍单独验证', async t => {
  const prompts = [], writes = [];
  const late = Promise.withResolvers();
  const detach = attachStepUpHost(prompt => {
    if (!prompt) return;
    prompts.push(prompt.scope);
    queueMicrotask(async () => {
      const verified = await api('/api/security/step-up', { body: { scope: prompt.scope } });
      completeStepUp(verified, prompt.id);
    });
  });
  t.after(() => { detach(); invalidateStepUpSession(); });
  const path = '/api/trade-requests/v1/write/crossex/control';
  const challenge = scope => Response.json({ code: 'step_up_required', scope, methods: ['password'] }, { status: 403 });
  await withFetch(async (url, init) => {
    const { scope, requestId, action } = JSON.parse(init.body);
    if (url === '/api/security/step-up') return Response.json({
      method: 'password', expiresAt: Date.now() + 86_400_000, ttlMs: 86_400_000, tradingMode: scope === 'trade', token: scope === 'trade' ? '' : 'short',
    });
    writes.push(init.body);
    if (action === 'handoff') return init.headers['x-pa-stepup-token'] === 'short' ? Response.json({ ok: true }) : challenge('standard');
    if (writes.length === 1) return late.promise;
    if (writes.length === 2) return challenge('trade');
    return Response.json({ requestId });
  }, async () => {
    const pending = api(path, { body: { action: 'pause', requestId: 'first' } });
    await api(path, { body: { action: 'stop', requestId: 'second' } });
    late.resolve(challenge('trade'));
    assert.equal((await pending).requestId, 'first');
    assert.equal(writes[0], writes[3]);
    assert.equal(writes[1], writes[2]);
    await api(path, { body: { action: 'handoff', requestId: 'third' } });
    await api(path, { body: { action: 'handoff', requestId: 'fourth' } });
    assert.deepEqual(prompts, ['trade', 'standard']);
    assert.equal(writes.length, 7);
  });
});

test('trade 令牌被服务端撤销后不复发旧 standard 令牌，也不与不同档并发合并弹窗', async t => {
  const client = createStepUpClient();
  let lastId = 0;
  client.attachStepUpHost(prompt => { if (prompt) lastId = prompt.id; });
  const first = client.requestStepUp({ scope: 'trade', methods: ['password'] });
  await assert.rejects(client.requestStepUp({ scope: 'standard', methods: ['password'] }), { code: 'step_up_unavailable' });
  client.cancelStepUp(undefined, lastId);
  await assert.rejects(first, { code: 'step_up_cancelled' });
  client.setStepUpToken('old-std', Date.now() + 300_000, 'password', 'standard');
  assert.equal(client.getStepUpToken(Date.now(), 'trade'), null);

  // 真实 api() 路径：已有 standard 内存令牌且 trade 令牌被服务端 403 撤销时，必须重新弹窗，绝不拿 standard 令牌重放
  const sent = [];
  const prompts = [];
  const detach = attachStepUpHost(prompt => {
    if (!prompt) return;
    prompts.push(prompt.scope);
    queueMicrotask(() => completeStepUp({ token: 'fresh-trade', expiresAt: Date.now() + 300_000, method: 'password' }, prompt.id));
  });
  t.after(() => { detach(); invalidateStepUpSession(); });
  setStepUpToken('old-std', Date.now() + 300_000, 'password', 'standard');
  setStepUpToken('revoked-trade', Date.now() + 300_000, 'password', 'trade');
  await withFetch(async (_url, init) => {
    const tok = init.headers['x-pa-stepup-token'];
    sent.push(tok);
    if (tok !== 'fresh-trade') {
      return Response.json({ code: 'step_up_required', scope: 'trade', methods: ['password'] }, { status: 403 });
    }
    return Response.json({ ok: true });
  }, async () => {
    await api('/api/crossex/start', { body: { requestId: 'req-revoked' } });
  });
  assert.deepEqual(prompts, ['trade']);
  assert.deepEqual(sent, ['revoked-trade', 'fresh-trade']);
});

function withFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve().then(fn).finally(() => { globalThis.fetch = original; });
}

test('api：只读预览与反查 POST 路由超时不误报实盘未知，空响应体与 null JSON 直接报读错', async () => {
  const queryPaths = [
    '/api/preview',
    '/api/four-leg/preview',
    '/api/native-spread/refresh',
    '/api/options/plans',
    '/api/read-token/lookup',
    '/api/varlighter/backtest',
    '/api/varlighter/lead/analyze',
    '/api/monitor/perpetual/price-history',
    '/api/monitor/perpetual/depth',
    '/api/monitor/perpetual/exit',
    '/api/var-screener/watch',
    '/api/apyx/refresh',
    '/api/exdiv-arb/preview/open',
    '/api/exdiv-arb/preview/close',
    '/api/exdiv-arb/preview/rebalance',
    '/api/exdiv-arb/refresh',
    '/api/funding-arb/refresh',
    '/api/security/audit/verify',
    '/api/update/check',
  ];

  for (const path of queryPaths) {
    await withFetch((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true }, timeoutMs: 5 }),
        error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /数据读取超时/.test(error.message),
        path,
      );
    });

    await withFetch(async () => new Response('', { status: 200 }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true } }),
        error => !(error instanceof ApiError) && /响应无法解析/.test(error.message),
        path,
      );
    });

    await withFetch(async () => new Response('null', { status: 200 }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true } }),
        error => !(error instanceof ApiError) && /响应无法解析/.test(error.message),
        `${path} null`,
      );
    });
  }
});

test('api：/api/asset/import 按 apply=false 区分只读预览与写入语义，写入 JSON null 不静默返空对象', async () => {
  await withFetch((_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }), async () => {
    await assert.rejects(
      api('/api/asset/import', { body: { apply: false, rows: [] }, timeoutMs: 5 }),
      error => !(error instanceof ApiError) && /原表预览超时/.test(error.message),
    );
    await assert.rejects(
      api('/api/asset/import', { body: { apply: true, rows: [] }, timeoutMs: 5 }),
      error => !(error instanceof ApiError) && /请求超时，结果未知/.test(error.message),
    );
  });

  await withFetch(async () => new Response('', { status: 200 }), async () => {
    await assert.rejects(
      api('/api/asset/import', { body: { apply: false, rows: [] } }),
      error => !(error instanceof ApiError) && /未收到预览结果/.test(error.message),
    );
  });

  await withFetch(async () => new Response('null', { status: 200 }), async () => {
    await assert.rejects(
      api('/api/confirm', { body: { previewId: 'p1' } }),
      error => !(error instanceof ApiError) && /响应无法解析，结果未知/.test(error.message),
    );
  });

  for (const status of [401, 409]) {
    await withFetch(async () => new Response(JSON.stringify({ code: `err_${status}`, message: `拒绝 ${status}`, extra: 1 }), { status }), async () => {
      await assert.rejects(
        api('/api/confirm', { body: { previewId: 'p1' } }),
        error => error instanceof ApiError && error.status === status && error.code === `err_${status}` && error.body?.extra === 1,
      );
    });
  }
});

test('api：写入接口仅 204 或 content-length 0 返回空对象，截断 HTTP 200 抛无 status 的未知错误', async () => {
  await withFetch(async () => new Response(null, { status: 204 }), async () => {
    assert.deepEqual(await api('/api/confirm', { body: { previewId: 'p1' } }), {});
    assert.deepEqual(await api('/api/settings', { body: { x: 1 }, method: 'PUT' }), {});
  });

  await withFetch(async () => new Response('', { status: 200, headers: { 'content-length': '0' } }), async () => {
    assert.deepEqual(await api('/api/confirm', { body: { previewId: 'p1' } }), {});
  });

  await withFetch(async () => new Response('{truncated', { status: 200 }), async () => {
    await assert.rejects(
      api('/api/confirm', { body: { previewId: 'p1' } }),
      error => !(error instanceof ApiError) && error.status === undefined && /结果未知/.test(error.message),
    );
  });

  await withFetch(async () => new Response('', { status: 200 }), async () => {
    await assert.rejects(
      api('/api/oil/rules', { body: { name: 'r1' } }),
      error => !(error instanceof ApiError) && error.status === undefined && /结果未知/.test(error.message),
    );
  });
});

test('api：版本化写入要求 200 和非空业务对象，其他成功状态或空正文结果待核对', async () => {
  const request = () => writeTradeRequest('/api/confirm', {
    previewId: 'p1', requestId: '12345678-0000-0000-0000-123456789abc',
  });
  const replies = [
    ['204', new Response(null, { status: 204 })],
    ['显式空 200', new Response('', { headers: { 'content-length': '0' } })],
    ['无长度的空 200', new Response('')],
    ['空对象', Response.json({})],
    ['null', Response.json(null)],
    ['数组', Response.json([{ id: 'job' }])],
    ['字符串', Response.json('ok')],
    ['截断的 JSON', new Response('{"job":')],
    ['202 带对象', Response.json({ job: { id: 'job' } }, { status: 202 })],
  ];
  for (const [name, reply] of replies) {
    await withFetch(async () => reply, async () => {
      await assert.rejects(request(), error => !(error instanceof ApiError) && error.status === undefined && /结果未知/.test(error.message), name);
    });
  }

  const accepted = { accepted: true, job: { id: 'job' } };
  await withFetch(async (path, init) => {
    assert.equal(path, '/api/trade-requests/v1/write/confirm');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-pa-executor'], '1');
    return Response.json(accepted);
  }, async () => assert.deepEqual(await request(), accepted));
});

test('api：版本化四腿确认须有组和两笔不同的任务，旧确认保留原响应', async () => {
  const path = '/api/four-leg/confirm';
  const body = { previewId: 'p1', requestId: '12345678-0000-0000-0000-123456789abc' };
  const valid = { accepted: true, group: 'group', jobs: [{ id: 'first' }, { id: 'second' }] };
  for (const response of [{ ...valid, accepted: false }, { ...valid, group: '' }, { ...valid, jobs: [valid.jobs[0]] },
    { ...valid, jobs: [valid.jobs[0], valid.jobs[0]] }]) {
    await withFetch(async () => Response.json(response), async () => {
      await assert.rejects(writeTradeRequest(path, body), /结果未知/);
      assert.deepEqual(await api(path, { body }), response);
    });
  }
  await withFetch(async () => Response.json(valid), async () => assert.deepEqual(await writeTradeRequest(path, body), valid));
});

test('F-P2-3 & #85 P2-3: 除息套利调仓/同步与状态写入型 /api/replay/run 归类为写操作，超时严格报结果未知', async () => {
  const writePaths = [
    '/api/exdiv-arb/rebalance',
    '/api/exdiv-arb/koru-rebalance/config',
    '/api/exdiv-arb/positions/exp-deadbeef0001/sync-remote',
    '/api/replay/run',
  ];

  for (const path of writePaths) {
    await withFetch((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true }, timeoutMs: 5 }),
        error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /请求超时，结果未知/.test(error.message),
        `${path} api timeout must be write-unknown`,
      );
      if (path.startsWith('/api/exdiv-arb/')) {
        await assert.rejects(
          writeTradeRequest(path, { requestId: '12345678-0000-0000-0000-123456789abc', sample: true }, { timeoutMs: 5 }),
          error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /请求超时，结果未知/.test(error.message),
          `${path} writeTradeRequest timeout must be write-unknown`,
        );
      }
    });
  }
});

test('Bitget 50× 四腿 20 条路由分类：1 GET 读 + 5 只读/预览 POST 不走写锁 + 14 写/凭据路由严格走写语义', async () => {
  const bgQueryPaths = [
    '/api/exdiv-arb/bitget-koru/refresh',
    '/api/exdiv-arb/bitget-koru/preview/open',
    '/api/exdiv-arb/bitget-koru/preview/close',
    '/api/exdiv-arb/bitget-koru/preview/rebalance',
    '/api/exdiv-arb/bitget-koru/preview/repair',
  ];

  for (const path of bgQueryPaths) {
    await withFetch((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true }, timeoutMs: 5 }),
        error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /数据读取超时/.test(error.message),
        `${path} 须归类只读查询，超时不得误报写操作结果未知`,
      );
    });

    await withFetch(async () => new Response('null', { status: 200 }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true } }),
        error => !(error instanceof ApiError) && /响应无法解析，稍后自动重试/.test(error.message),
        `${path} null JSON 须按只读解析错误提示`,
      );
    });
  }

  // GET state 保持只读查询语义
  await withFetch((_input, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
  }), async () => {
    await assert.rejects(
      api('/api/exdiv-arb/bitget-koru/state', { timeoutMs: 5 }),
      error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /数据读取超时/.test(error.message),
      'GET /api/exdiv-arb/bitget-koru/state 须归类只读查询',
    );
  });

  const bgNumberedWritePaths = [
    '/api/exdiv-arb/bitget-koru/config',
    '/api/exdiv-arb/bitget-koru/open',
    '/api/exdiv-arb/bitget-koru/close',
    '/api/exdiv-arb/bitget-koru/stop',
    '/api/exdiv-arb/bitget-koru/rebalance',
    '/api/exdiv-arb/bitget-koru/reconcile',
    '/api/exdiv-arb/bitget-koru/repair',
    '/api/exdiv-arb/bitget-koru/handoff',
    '/api/exdiv-arb/bitget-koru/accounts/bitget',
    '/api/exdiv-arb/bitget-koru/accounts/binance',
    '/api/exdiv-arb/bitget-koru/accounts/okx/add',
    '/api/exdiv-arb/bitget-koru/accounts/okx/credentials',
    '/api/exdiv-arb/bitget-koru/accounts/okx/update',
    '/api/exdiv-arb/bitget-koru/accounts/okx/remove',
  ];
  assert.equal(1 + bgQueryPaths.length + bgNumberedWritePaths.length, 20, '必须覆盖全部 20 条路由');

  for (const path of bgNumberedWritePaths) {
    await withFetch((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true }, timeoutMs: 5 }),
        error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /请求超时，结果未知/.test(error.message),
        `${path} 须走写语义，超时必须报结果未知`,
      );
    });

    await withFetch(async () => new Response('null', { status: 200 }), async () => {
      await assert.rejects(
        api(path, { body: { sample: true } }),
        error => !(error instanceof ApiError) && /响应无法解析，结果未知/.test(error.message),
        `${path} null JSON 须按写语义报结果未知`,
      );
    });

    await withFetch((_input, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }), async () => {
      await assert.rejects(
        writeTradeRequest(path, { requestId: '12345678-0000-0000-0000-123456789abc', sample: true }, { timeoutMs: 5 }),
        error => !(error instanceof ApiError) && error.name === 'TimeoutError' && /请求超时，结果未知/.test(error.message),
        `${path} writeTradeRequest 超时必须报结果未知`,
      );
    });
  }
});
