import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError, writeTradeRequest } from '../src/api.ts';
import { attachStepUpHost, completeStepUp, invalidateStepUpSession } from '../src/shared/step-up-client.ts';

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
      method: 'password', expiresAt: Date.now() + 300_000, tradingMode: scope === 'trade', token: scope === 'trade' ? '' : 'short',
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
