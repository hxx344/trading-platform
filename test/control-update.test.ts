import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { createControl } from '../src/control/main.ts';
import { createExecutorServer } from '../src/http.ts';
import { hashPassword, parsePasswordHash } from '../src/login-password.ts';
import { createSecurityRuntime } from '../src/service/security-wiring.ts';
import { createReadTokens } from '../src/read-token.ts';
import { submitImportRequest } from '../src/service/import-channel.ts';
import { readImportResult } from '../src/service/import-handoff.ts';
import { takeImportRequest, writeImportResult } from '../src/service/import-helper-channel.ts';
import { TAKEN_QUARANTINE_TTL_MS, sweepStaleTaken } from '../src/service/take-handoff.ts';
import { legacyUpdateJob } from '../src/service/update-legacy.ts';
import { takeUpdateRequest } from '../src/service/update-helper.ts';
import { createHarness } from './harness.ts';

test('在线更新经执行面授权，控制面校验原请求并沿用 root 助手的交接文件', async t => {
  const h = createHarness();
  const root = join(h.dir, 'releases', 'installed'), handoff = join(h.dir, 'handoff');
  mkdirSync(join(root, 'web', 'dist'), { recursive: true });
  mkdirSync(handoff);
  writeFileSync(join(root, 'web', 'dist', 'index.html'), '<title>控制面</title>');
  writeFileSync(join(root, 'VERSION'), 'v0.64.0 0123456789ab\n');
  writeFileSync(join(h.dir, '.update-helper'), 'enabled\n');
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\tp-update-${randomUUID()}` : join(h.dir, 'execution.sock');
  let checks = 0;
  const control = createControl({ current: root, socketPath, importDir: handoff, updateFetch: async () => {
    checks++;
    return Response.json({ tag_name: 'v0.65.0', name: '页面更新' });
  } });
  control.server.listen(0, '127.0.0.1');
  await once(control.server, 'listening');
  const port = (control.server.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
  const legacyDir = join(h.dir, 'old-import');
  mkdirSync(legacyDir);
  const readTokens = createReadTokens({ dir: h.dir });
  const system = readTokens.generate({ name: '系统只读测试', scopes: ['system'] });
  const other = readTokens.generate({ name: '范围错误测试', scopes: ['public'] });
  const password = 'update-control-fixture';
  const security = createSecurityRuntime({ dir: h.dir, password: parsePasswordHash(await hashPassword(password)), log() {} });
  let submissions = 0;
  const engine = createExecutorServer({ executor: h.ex, browserPort: port, accessToken: 'update-test-login',
    readTokens, security: security.bridge,
    imports: {
      submit: body => { submissions++; return submitImportRequest(legacyDir, body); },
      latest: () => readImportResult(legacyDir),
      legacyUpdate: () => legacyUpdateJob(legacyDir),
    },
  });
  engine.listen(socketPath);
  await once(engine, 'listening');
  t.after(async () => {
    control.close();
    await Promise.all([control.server, engine].map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    security.close();
    h.dispose();
  });
  const login = await fetch(base + '/login?token=update-test-login', { redirect: 'manual' });
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const post = (path: string, headers: Record<string, string>, body: string) => fetch(base + path, { method: 'POST', headers, body });
  assert.equal((await fetch(base + '/api/update', { headers: { 'x-trading-platform-control': '1' } })).status, 401);
  const wrongHost = await new Promise<number | undefined>((resolve, reject) => {
    httpRequest(base + '/', { headers: { cookie, host: 'invalid.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(wrongHost, 421);
  const check = '/api/update/check', apply = '/api/update/apply';
  assert.equal((await post(check, { cookie }, '{}')).status, 403);
  assert.equal((await post(check, headers, 'bad')).status, 400);
  assert.equal((await post(check, headers, 'x'.repeat(16 * 1024 + 1))).status, 413);
  assert.equal(checks, 0);
  const oldJob = { id: randomUUID(), version: 'v0.64.0', from: 'v0.63.0', startedAt: Date.now(), at: Date.now(), phase: 'running', message: '正在切换', output: [] };
  const oldResult = join(legacyDir, 'update-result.json');
  const earlier = { ...oldJob, id: randomUUID(), startedAt: oldJob.startedAt - 1000, at: oldJob.at - 900, phase: 'done' };
  // A downgrade and a second migration leave a valid result from the first split installation behind.
  writeFileSync(join(handoff, 'update-result.json'), JSON.stringify(earlier));
  writeFileSync(oldResult, JSON.stringify(oldJob));
  const checked = await post(check, headers, '{}');
  assert.equal(checked.status, 200);
  const view = await checked.json() as { current: { version: string }; enabled: boolean; available: boolean; job: typeof oldJob };
  assert.deepEqual([view.current.version, view.enabled, view.available, checks], ['v0.64.0', true, true, 1]);
  assert.deepEqual(view.job, oldJob, '手动检查与自动读取都跟踪本次迁移请求');
  const file = join(handoff, 'update-request.json');
  const statusJob = async () => (await (await fetch(base + '/api/update', { headers })).json() as { job: typeof oldJob | null }).job;
  assert.deepEqual(await statusJob(), oldJob);
  const bearer = { authorization: `Bearer ${system.token}` };
  const updateRead = await fetch(base + '/api/update', { headers: bearer });
  assert.equal(updateRead.status, 200);
  const { job: readJob } = await updateRead.json() as { job: Record<string, unknown> };
  assert.deepEqual(Object.keys(readJob).sort(), ['at', 'from', 'installed', 'phase', 'stale', 'startedAt', 'step', 'version']);
  assert.deepEqual([readJob.version, readJob.phase], [oldJob.version, oldJob.phase]);
  assert.equal((await fetch(base + '/api/update', { headers: { authorization: `Bearer ${other.token}` } })).status, 403);
  assert.equal((await post(apply, bearer, '{"version":"v0.65.0"}')).status, 403);
  const importPath = '/api/import';
  assert.equal((await fetch(base + importPath, { headers: bearer })).status, 403);
  assert.equal((await post(importPath, { cookie }, '{"action":"preview"}')).status, 403);
  assert.equal((await post(importPath, headers, 'bad')).status, 400);
  assert.equal((await post(importPath, headers, 'x'.repeat(16 * 1024 + 1))).status, 413);
  assert.equal(submissions, 0);
  assert.equal(existsSync(join(legacyDir, 'request.json')), false);
  const imported = await post(importPath, headers, '{"action":"import","monitor":true}');
  assert.equal(imported.status, 200);
  const receipt = await imported.json() as { id: string; at: number };
  const owner = statSync(legacyDir);
  assert.deepEqual(takeImportRequest(legacyDir, owner), { ...receipt, action: 'import', monitor: true });
  const reply = { ...receipt, action: 'import', phase: 'done', message: '已处理' } as const;
  writeImportResult(legacyDir, reply, owner);
  assert.deepEqual(await (await fetch(base + importPath, { headers })).json(), { result: reply });
  assert.equal(submissions, 1);

  assert.equal((await post(apply, headers, '{"version":"v0.65.0"}')).status, 409, '迁移更新仍在进行');
  const preview = base + '/api/update?preview=v0.65.0';
  assert.equal((await fetch(preview, { headers })).status, 409);
  oldJob.phase = 'done';
  writeFileSync(oldResult, JSON.stringify(oldJob));
  assert.deepEqual(await statusJob(), oldJob, '旧浏览器继续跟踪原请求编号');
  assert.equal((await fetch(preview)).status, 401);
  assert.equal((await fetch(preview, { headers: bearer })).status, 403);
  assert.equal((await fetch(base + '/api/update?preview=v0.66.0', { headers })).status, 409);
  assert.equal(checks, 1, '普通轮询、未授权、在途更新与目标不匹配不触发下载');
  const impact = await (await fetch(preview, { headers })).json() as { impact: { reason: string } };
  assert.equal(impact.impact.reason, 'unverified', '替身返回版本 JSON 而非签名清单，预览不推断安全');
  assert.equal(checks, 3);
  assert.equal(existsSync(file), false, '预览不写入交接目录');
  assert.equal((await post(apply, headers, '{"version":"v0.64.1"}')).status, 409);
  assert.equal(existsSync(file), false);
  const body = '{"from":"v0.64.0","version":"v0.65.0"}';
  security.stepUp.setRequireWithout2fa(true);
  assert.equal((await post(apply, headers, body)).status, 403);
  assert.equal(existsSync(file), false, '验证前不能交接更新');
  const verified = await post('/api/security/step-up', headers, JSON.stringify({ scope: 'update', password }));
  assert.equal(verified.status, 200);
  const proof = verified.headers.getSetCookie()[0]!;
  assert.match(proof, /_update=.*Path=\/api\/update\/apply; HttpOnly; SameSite=Strict/);
  headers.cookie += '; ' + proof.split(';')[0];
  assert.equal((await post(apply, headers, '{"from":"v0.63.0","version":"v0.65.0"}')).status, 409,
    '二次验证后，即使目标仍是最新版也拒绝与预览起点不符的请求');
  assert.equal(existsSync(file), false);
  const accepted = await post(apply, headers, body);
  assert.equal(accepted.status, 200);
  const { pending } = await accepted.json() as { pending: { id: string } };
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([saved.id, saved.version, saved.from], [pending.id, 'v0.65.0', 'v0.64.0']);
  assert.deepEqual(await statusJob(), earlier, '新目录已有待处理请求时优先显示新目录的记录');
  assert.equal((await post(apply, headers, body)).status, 409);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), saved);
});

test('页面助手将误投的目录移出监听路径，保留内容并能处理下一份请求', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-handoff-'));
  try {
    const owner = { uid: statSync(dir).uid };
    for (const [name, take] of [['request.json', takeImportRequest], ['update-request.json', takeUpdateRequest]] as const) {
      const path = join(dir, name);
      mkdirSync(path);
      writeFileSync(join(path, 'keep'), '保留');
      assert.ok('invalid' in take(dir, owner)!);
      assert.equal(existsSync(path), false);
      const quarantine = readdirSync(dir).find(item => item.startsWith(name + '.taken-'))!;
      assert.equal(readFileSync(join(dir, quarantine, 'keep'), 'utf8'), '保留');
      assert.equal(take(dir, owner), null);
      const request = { id: randomUUID(), at: Date.now(), ...(name === 'request.json' ? { action: 'preview' } : { version: 'v0.65.0' }) };
      writeFileSync(path, JSON.stringify(request));
      assert.equal((take(dir, owner) as { id: string }).id, request.id);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('P3-1: take-handoff 自动清理超期（>7 天）.taken-<uuid> 隔离项，保留未到期隔离项且不跟随符号链接', () => {
  const root = mkdtempSync(join(tmpdir(), 'tp-handoff-stale-'));
  const dir = join(root, 'handoff');
  const outside = join(root, 'outside');
  mkdirSync(dir);
  mkdirSync(outside);
  writeFileSync(join(outside, 'must-keep.txt'), 'protected');

  try {
    const now = 1_800_000_000_000;
    const staleDir = join(dir, `request.json.taken-${randomUUID()}`);
    const freshDir = join(dir, `update-request.json.taken-${randomUUID()}`);
    const staleFile = join(dir, `update-request.json.taken-${randomUUID()}`);
    const unrelatedOld = join(dir, 'result.json');

    mkdirSync(join(staleDir, 'nested'), { recursive: true });
    writeFileSync(join(staleDir, 'nested', 'payload'), 'stale');
    // Place a directory junction inside the stale quarantine tree: cleanup MUST unlink the junction, never recurse into `outside`.
    symlinkSync(outside, join(staleDir, 'escape-junction'), 'junction');

    mkdirSync(freshDir);
    writeFileSync(join(freshDir, 'keep'), 'fresh');
    writeFileSync(staleFile, 'stale-file');
    writeFileSync(unrelatedOld, '{"phase":"done"}');

    const eightDaysAgo = new Date(now - TAKEN_QUARANTINE_TTL_MS - 86_400_000);
    const sixDaysAgo = new Date(now - TAKEN_QUARANTINE_TTL_MS + 86_400_000);
    utimesSync(staleDir, eightDaysAgo, eightDaysAgo);
    utimesSync(staleFile, eightDaysAgo, eightDaysAgo);
    utimesSync(unrelatedOld, eightDaysAgo, eightDaysAgo);
    utimesSync(freshDir, sixDaysAgo, sixDaysAgo);

    const removed = sweepStaleTaken(dir, { now });
    assert.equal(removed, 2);
    assert.equal(existsSync(staleDir), false, '超期隔离目录应被清理');
    assert.equal(existsSync(staleFile), false, '超期隔离文件应被清理');
    assert.equal(existsSync(join(outside, 'must-keep.txt')), true, '不得跟随隔离目录内的符号链接/junction 删除外部文件');
    assert.equal(existsSync(freshDir), true, '未超期（<=7 天）隔离目录必须保留');
    assert.equal(readFileSync(join(freshDir, 'keep'), 'utf8'), 'fresh');
    assert.equal(existsSync(unrelatedOld), true, '非 .taken-<uuid> 文件不得被清理');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
