// Exercise the installed control CLI against a separate real executor with simulated exchanges. During the outage
// the test observes committed SQLite rows through a read-only connection and never drives an executor tick itself.
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { Executor } from '../src/executor.ts';
import type { ExchangeSnapshot } from './fixtures/continuity-executor.ts';
import { openIntent } from './harness.ts';

interface State {
  generation: number;
  jobs: ReturnType<Executor['recentJobs']>;
}
interface Status { health: { startedAt: number; generation: number }; exchange: ExchangeSnapshot }

/** This test deliberately kills a listener and binds a new process to the same port. Keep each ordinary request on
 * a fresh TCP connection, apart from the deliberately unread confirm socket below. No write is automatically retried. */
function requestOnce(url: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: options.method, headers: options.headers, signal: options.signal ?? AbortSignal.timeout(5000), agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', fail);
      res.on('end', () => {
        const headers = new Headers();
        for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
        resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers }));
      });
    });
    function fail(error: Error) { reject(new Error(`${options.method ?? 'GET'} ${new URL(url).pathname}: ${error.message}`, { cause: error })); }
    req.on('error', fail); req.end(options.body);
  });
}
const EXECUTION_BUILD = 'a'.repeat(64);

async function until<T>(description: string, read: () => T | null | Promise<T | null>): Promise<T> {
  const deadline = performance.now() + 20_000;
  do {
    const value = await read();
    if (value !== null) return value;
    await pause(50);
  } while (performance.now() < deadline);
  throw new Error(`等待超时：${description}`);
}

function watch(child: ChildProcess) {
  let errors = '';
  child.stderr?.setEncoding('utf8').on('data', text => { errors += text; });
  const closed = new Promise<void>(resolve => child.once('close', resolve));
  return {
    child,
    check() { assert.ok(child.exitCode === null && child.signalCode === null, `子进程提前退出：${errors}`); },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    },
  };
}

function release(dir: string, version: string, script: string): string {
  const root = join(dir, version), dist = join(root, 'web', 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });
  writeFileSync(join(root, 'VERSION'), `${version} 0123456789ab\n`);
  writeFileSync(join(root, '.executor-sha256'), EXECUTION_BUILD);
  writeFileSync(join(dist, 'index.html'), `<!doctype html><title>${version}</title><script src="/assets/${script}"></script>`);
  writeFileSync(join(dist, 'assets', script), `document.title = "${version}";\n`.repeat(32));
  return root;
}

test('更换页面版本、杀掉并重启控制面期间，两腿交易按原记录继续', { timeout: 90_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-continuity-'));
  const children: ReturnType<typeof watch>[] = [];
  let db: DatabaseSync | undefined;
  t.after(async () => {
    db?.close();
    await Promise.all(children.map(service => service.kill()));
    rmSync(dir, { recursive: true, force: true });
  });
  const current = join(dir, 'current'), next = join(dir, 'next'), listen = join(dir, 'listen.json');
  symlinkSync(release(dir, 'v0.64.0', 'old.js'), current, 'junction');
  symlinkSync(release(dir, 'v0.64.1', 'new.js'), next, 'junction');
  const socket = process.platform === 'win32' ? `\\\\.\\pipe\\tp-continuity-${randomUUID()}` : join(dir, 'executor.sock');
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
  writeFileSync(listen, JSON.stringify({ port, host: null }));
  const execution = watch(fork(new URL('./fixtures/continuity-executor.ts', import.meta.url), [dir, socket, String(port), EXECUTION_BUILD], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  }));
  children.push(execution);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  async function startControl() {
    const main = fileURLToPath(new URL('../src/control/main.ts', import.meta.url));
    const service = watch(spawn(process.execPath, [main, '--current', current, '--socket', socket, '--listen-file', listen], { stdio: ['ignore', 'ignore', 'pipe'] }));
    children.push(service);
    await until('控制面就绪', async () => {
      execution.check(); service.check();
      try {
        const response = await requestOnce(base + '/api/ready', { signal: AbortSignal.timeout(2_000) });
        const value = await response.json() as { ready: boolean };
        return response.ok && value.ready ? true : null;
      } catch { return null; }
    });
    return service;
  }
  const original = await startControl();
  assert.equal((await requestOnce(base + '/api/state')).status, 401);
  const login = await requestOnce(readFileSync(join(dir, 'access-url'), 'utf8').trim());
  assert.equal(login.status, 303);
  const cookie = login.headers.getSetCookie()[0]?.split(';')[0];
  assert.ok(cookie);
  const headers = { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' };
  async function api<T>(path: string, body?: unknown): Promise<T> {
    const response = await requestOnce(base + path, { headers, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(5_000) });
    const payload = await response.text();
    assert.equal(response.status, 200, `${path}：${payload}`);
    return JSON.parse(payload) as T;
  }
  async function page(path: string) {
    const response = await requestOnce(base + path, { headers: { cookie } });
    assert.equal(response.status, 200);
    return response.text();
  }
  assert.match(await page('/'), /\/assets\/old\.js/);
  assert.match(await page('/assets/old.js'), /v0\.64\.0/);

  const preview = await api<{ id: string }>('/api/preview', openIntent({ orderType: 'limit', limitPrice: '70', timeoutMs: 120_000 }));
  const confirm = { previewId: preview.id, requestId: randomUUID(), confirmLive: true };
  // The client sends the complete confirm and never reads the reply. Its only recovery after the crash is the same
  // session and request ID. A second client can see the committed job while this connection is paused.
  const pendingReply = connect(port, '127.0.0.1');
  t.after(() => pendingReply.destroy());
  await once(pendingReply, 'connect');
  pendingReply.on('error', () => { /* control can reset this connection when killed */ });
  pendingReply.pause();
  const body = JSON.stringify(confirm);
  pendingReply.write(['POST /api/confirm HTTP/1.1', `Host: 127.0.0.1:${port}`, `Cookie: ${cookie}`, 'X-PA-Executor: 1',
    'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, '', body].join('\r\n'));
  const active = await until('交易首腿挂单', async () => {
    execution.check();
    const [job] = (await api<State>('/api/state')).jobs;
    return job?.legs[0].operation?.state === 'open' ? { job } : null;
  });
  const before = await api<Status>('/api/status');
  assert.equal(before.exchange.pid, execution.child.pid);
  assert.notEqual(before.exchange.pid, original.child.pid);
  assert.deepEqual(before.exchange.arrivals, { lead: 1, hedge: 0 });

  // Linux replaces the active symlink atomically and reloads via systemd's signal. A Windows junction must first be
  // unlinked. The first request through the same live control process then observes the new physical release.
  if (process.platform === 'win32') unlinkSync(current);
  renameSync(next, current);
  if (process.platform !== 'win32') original.child.kill('SIGHUP');
  await until('同一控制进程提供新页面', async () => { original.check(); return (await page('/')).includes('/assets/new.js') ? true : null; });
  assert.match(await page('/assets/new.js'), /v0\.64\.1/);
  assert.match(await page('/assets/old.js'), /v0\.64\.0/, '切换前已发出的 HTML 仍能载入自己的脚本');
  const oldAsset = await fetch(base + '/assets/old.js', { headers: { cookie, 'accept-encoding': 'gzip' } });
  assert.equal(oldAsset.headers.get('content-encoding'), 'gzip');
  assert.match(await oldAsset.text(), /v0\.64\.0/);
  assert.equal((await api<State>('/api/state')).jobs[0].id, active.job.id);
  await original.kill();
  pendingReply.destroy();
  const downAt = performance.now();
  await assert.rejects(requestOnce(base + '/api/ready', { signal: AbortSignal.timeout(1_500) }));
  execution.child.send('fill');
  db = new DatabaseSync(join(dir, 'executor.sqlite'), { readOnly: true });
  const rows = db.prepare('SELECT status AS job FROM jobs WHERE id = ? AND final = 1');
  const settled = await until('控制面离线时原任务持久化结清', () => {
    execution.check();
    return rows.get(active.job.id) ?? null;
  });
  assert.deepEqual({ ...settled }, { job: 'completed' });
  const offlineMs = Math.round(performance.now() - downAt);

  const replacement = await startControl();
  assert.notEqual(replacement.child.pid, original.child.pid);
  assert.match(await page('/'), /\/assets\/new\.js/);
  const probe = () => spawnSync(process.execPath, [fileURLToPath(new URL('../src/control/probe.ts', import.meta.url)),
    '--current', current, '--listen-file', listen], { encoding: 'utf8', timeout: 6_000 });
  const healthy = probe();
  assert.equal(healthy.status, 0, healthy.stderr);
  const replay = await api<{ duplicate: boolean; job: { id: string } }>('/api/confirm', confirm);
  assert.deepEqual([replay.duplicate, replay.job.id], [true, active.job.id]);
  const state = await api<State>('/api/state'), status = await api<Status>('/api/status');
  assert.deepEqual([status.exchange.pid, status.health.startedAt, state.generation], [before.exchange.pid, before.health.startedAt, before.health.generation]);
  const [job] = state.jobs;
  assert.equal(state.jobs.length, 1);
  assert.equal(job.id, active.job.id);
  assert.deepEqual(job.legs.map(leg => leg.filledQuantity), ['1', '1']);
  assert.deepEqual(job.legs.map(leg => leg.operation?.clientOrderId), status.exchange.orderIds);
  assert.equal(job.legs[0].operation?.clientOrderId, active.job.legs[0].operation?.clientOrderId);
  assert.deepEqual(status.exchange.arrivals, { lead: 1, hedge: 1 });
  t.diagnostic(`控制 PID ${original.child.pid} → ${replacement.child.pid}，执行 PID ${status.exchange.pid}、租约代次 ${state.generation} 持续运行。控制面离线 ${offlineMs} ms 内完成两腿各 1。`);

  // Shutdown in the other direction: an otherwise live control must not serve a cached page or advertise readiness.
  await execution.kill();
  const unavailable = await requestOnce(base + '/api/ready');
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { ready: false });
  assert.equal((await requestOnce(base + '/', { headers: { cookie } })).status, 503);
  assert.equal(probe().status, 1, '执行面退出后，正式部署探针必须拒绝认定切换成功');
});
