import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { createMarketClient, MarketError } from '../src/market/ipc.ts';
import { createNewsOperations } from '../src/market/observer-data.ts';
import { createMarketServer } from '../src/market/server.ts';
import { createRemoteMonitor } from '../src/service/remote-monitor.ts';

test('上游忽略取消时行情 RPC 仍在服务端截止，随后释放名额', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-market-rpc-')), socket = process.platform === 'win32' ? `\\\\.\\pipe\\rpc-${randomUUID()}` : join(dir, 'rpc.sock');
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const service = createMarketServer({ test: { async call(op) {
    if (op === 'test.fast') return 'ok';
    entered(); return new Promise(() => {});
  }, stream() {} } }, 'fixture', { maxCalls: 1, callTimeoutMs: 600 });
  service.server.listen(socket); await once(service.server, 'listening');
  const client = createMarketClient(socket);
  try {
    const slow = assert.rejects(client.call('test.slow', {}), error => error instanceof MarketError && error.status === 503);
    await started;
    await assert.rejects(client.call('test.fast', {}), error => error instanceof MarketError && error.status === 429);
    await slow;
    assert.equal(await client.call('test.fast', {}), 'ok');
  } finally { client.close(); service.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('多次行情 RPC 调用完成后不残留 caller 取消监听器', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-market-listeners-'));
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\rpc-clean-${randomUUID()}` : join(dir, 'rpc.sock');
  const service = createMarketServer({ test: { async call(op) { if (op === 'test.fast') return 'ok'; return 'unknown'; }, stream() {} } }, 'fixture', { maxCalls: 4, callTimeoutMs: 600 });
  service.server.listen(socket); await once(service.server, 'listening');
  const client = createMarketClient(socket);
  const caller = new AbortController();
  try {
    for (let i = 0; i < 20; i++) {
      assert.equal(await client.call('test.fast', {}, caller.signal), 'ok');
      assert.equal(getEventListeners(caller.signal, 'abort').length, 0);
    }
    const preAborted = new AbortController();
    preAborted.abort(new Error('already'));
    await assert.rejects(client.call('test.fast', {}, preAborted.signal));
    assert.equal(getEventListeners(preAborted.signal, 'abort').length, 0);
  } finally { client.close(); service.close(); rmSync(dir, { recursive: true, force: true }); }
});

function rawStreamPost(socketPath: string, op: string, input: unknown): Promise<{ status: number; contentType: string; body: Record<string, unknown> }> {
  const payload = Buffer.from(JSON.stringify(input ?? null));
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      socketPath,
      path: `/market/v1/stream/${op}`,
      method: 'POST',
      agent: false,
      headers: { host: 'localhost', 'content-type': 'application/json', 'content-length': payload.length },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          contentType: String(res.headers['content-type'] ?? ''),
          body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
        });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('流式 IPC 在刷出 200 头前完成存在性与同步占锁预检，透传 400/404/409/503 JSON 且客户端非 200 不置 online', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-market-stream-precheck-'));
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\stream-precheck-${randomUUID()}` : join(dir, 'rpc.sock');
  const news = createNewsOperations({
    log() {},
    fetchImpl: async () => new Response('[]', { status: 200 }),
    connect: () => ({ addEventListener() {}, send() {}, close() {} }),
  });
  const service = createMarketServer({
    books: { async call() { return 'ok'; } },
    news,
    closing: { async call() { return null; }, stream() { throw new MarketError('服务正在关闭', 503); } },
    asyncFail: { async call() { return null; }, async stream() { throw new MarketError('异步预检占锁冲突', 409); } },
  }, 'fixture');
  service.server.listen(socket);
  await once(service.server, 'listening');
  const client1 = createMarketClient(socket);
  const client2 = createMarketClient(socket);
  let stop1 = () => {};
  let stop2 = () => {};
  let stop404 = () => {};
  try {
    const noStream = await rawStreamPost(socket, 'books.watch', null);
    assert.deepEqual([noStream.status, noStream.contentType, noStream.body.message], [404, 'application/json', '未知公开行情订阅']);

    const unknownOp = await rawStreamPost(socket, 'news.unknown', { owner: randomUUID() });
    assert.deepEqual([unknownOp.status, unknownOp.contentType, unknownOp.body.message], [404, 'application/json', '未知公开采集订阅']);

    const badInput = await rawStreamPost(socket, 'news.owner', { owner: 'not-a-uuid' });
    assert.deepEqual([badInput.status, badInput.contentType, badInput.body.message], [400, 'application/json', '公开采集请求格式无效']);

    const unavailable = await rawStreamPost(socket, 'closing.feed', null);
    assert.deepEqual([unavailable.status, unavailable.contentType, unavailable.body.message], [503, 'application/json', '服务正在关闭']);

    const asyncConflict = await rawStreamPost(socket, 'asyncFail.feed', null);
    assert.deepEqual([asyncConflict.status, asyncConflict.contentType, asyncConflict.body.message], [409, 'application/json', '异步预检占锁冲突']);

    let ready1!: () => void;
    const firstReady = new Promise<void>(resolve => { ready1 = resolve; });
    stop1 = client1.stream('news.owner', { owner: randomUUID() }, {
      data(value) {
        if ((value as { type?: string })?.type === 'ready') ready1();
      },
      down() {},
    });
    await firstReady;

    // 已有持有者时新订阅必须直接返回 409 JSON，而非 200 OK + 空流截断
    const conflict = await rawStreamPost(socket, 'news.owner', { owner: randomUUID() });
    assert.deepEqual([conflict.status, conflict.contentType, conflict.body.message], [409, 'application/json', '公开采集已有持有者']);

    // ipc.ts 收到 404/409 非 200 响应时不置 online，不误触发 callbacks.down()；待前持有者释放后经退避自动接管
    let downs404 = 0;
    stop404 = client2.stream('books.watch', null, { data() {}, down() { downs404++; } });

    let downs2 = 0;
    let ready2!: () => void;
    const secondReady = new Promise<void>(resolve => { ready2 = resolve; });
    stop2 = client2.stream('news.owner', { owner: randomUUID() }, {
      data(value) {
        if ((value as { type?: string })?.type === 'ready') ready2();
      },
      down() { downs2++; },
    });
    await pause(80);
    assert.equal(downs404, 0);
    assert.equal(downs2, 0);

    stop1();
    await secondReady;
    assert.equal(downs2, 0);
    assert.equal(downs404, 0);
  } finally {
    stop404();
    stop2();
    stop1();
    client2.close();
    client1.close();
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('remote-monitor 首帧前断流（异步 down 与同步 downDuringOpen）均经 waitRetry 退避重连，两次连接间隔 ≥ 200ms', async () => {
  // 1) 首帧前异步断流（200 OK 后未收首帧即 EOF）
  const asyncOpens: number[] = [];
  let asyncResolve3!: () => void;
  const asyncReached3 = new Promise<void>(resolve => { asyncResolve3 = resolve; });
  const asyncRemote = createRemoteMonitor({
    epoch: () => 'epoch-1',
    call: async () => ({ ok: true, value: { quotePatches: 1, backgroundBooks: 1, fundingWindows: 1 } }) as never,
    stream(_op, _input, callbacks) {
      asyncOpens.push(performance.now());
      if (asyncOpens.length >= 3) {
        asyncResolve3();
      } else {
        setImmediate(() => callbacks.down());
      }
      return () => {};
    },
  }).perpetual;
  const stopAsync = asyncRemote.subscribe(() => {}, () => {});
  try {
    await asyncReached3;
    assert.ok(asyncOpens[1]! - asyncOpens[0]! >= 200, `第 1→2 次重连间隔 ${asyncOpens[1]! - asyncOpens[0]!}ms 应 ≥ 200ms`);
    assert.ok(asyncOpens[2]! - asyncOpens[1]! >= 400, `第 2→3 次指数退避间隔 ${asyncOpens[2]! - asyncOpens[1]!}ms 应 ≥ 400ms`);
  } finally {
    stopAsync();
  }

  // 2) 首帧前同步断流（downDuringOpen）
  const syncOpens: number[] = [];
  let syncResolve2!: () => void;
  const syncReached2 = new Promise<void>(resolve => { syncResolve2 = resolve; });
  const syncRemote = createRemoteMonitor({
    epoch: () => 'epoch-2',
    call: async () => ({ ok: true, value: { quotePatches: 1 } }) as never,
    stream(_op, _input, callbacks) {
      syncOpens.push(performance.now());
      if (syncOpens.length === 1) callbacks.down();
      else syncResolve2();
      return () => {};
    },
  }).perpetual;
  const stopSync = syncRemote.subscribe(() => {}, () => {});
  try {
    await syncReached2;
    assert.ok(syncOpens[1]! - syncOpens[0]! >= 200, `同步 downDuringOpen 重连间隔 ${syncOpens[1]! - syncOpens[0]!}ms 应 ≥ 200ms`);
  } finally {
    stopSync();
  }
});
