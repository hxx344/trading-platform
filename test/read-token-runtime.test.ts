import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { READ_SCOPES, createReadTokens } from '../src/read-token.ts';
import { runExecutor } from '../src/runtime.ts';
import { createNotifier } from '../src/service/feishu.ts';
import { createServiceLog } from '../src/service/service-log.ts';
import { TRADE_REQUEST_DOMAINS, TRADE_REQUEST_STATUS_PATH } from '../src/trade-request.ts';
import { createHarness } from './harness.ts';
import { assertMasked, mcpRead } from './module-read-fixture.ts';

test('运行器健康、飞书队列和日志库逐范围投影，非空日志校验增量和超限', async t => {
  const h = createHarness(), tokens = createReadTokens({ dir: h.dir, log() {} });
  const marker = '0x' + 'ad'.repeat(20), privateText = 'synthetic-outbox-text', host = 'runtime-fixture.example.invalid';
  const logs = createServiceLog({ file: join(h.dir, 'logs.sqlite') });
  logs.append('普通记录'); logs.append('账户 ' + marker + ' 读取失败 192.0.2.38');
  let deliveries = 0;
  const notifier = createNotifier({ file: join(h.dir, 'notify.sqlite'), feishu: { webhook: 'https://notify.invalid/fixture', secret: 'fixture' },
    events: () => [], latestSeq: () => 0,
    fetchImpl: async () => { deliveries++; throw new Error('offline'); }, log() {} });
  notifier.notify(privateText + ' ' + marker);
  // The history upkeep loop (the only one without passes) fails its first round with a text naming a masked account and a
  // host; the error stays as the loop's last error after later rounds succeed.
  const loopError = 'fixture-loop-error 账户 ***adad 连接失败 https://' + host + '/stream';
  const maintain = h.ex.maintain.bind(h.ex);
  let failed = false;
  t.mock.method(h.ex, 'maintain', () => { if (!failed) { failed = true; throw new Error(loopError); } return maintain(); });
  const run = runExecutor({ executor: h.ex, store: h.store, dir: h.dir, port: 0, readTokens: tokens, startedMessage: '离线状态测试', passes: [], log() {},
    views: { status: () => ({ feishu: notifier.status() }),
      logs: (filter, before, limit) => logs.page({ filter, before, limit }) } });
  t.after(async () => { await run.shutdown(); notifier.close(); logs.close(); h.dispose(); });
  const accessFile = join(h.dir, 'access-url');
  const deadline = Date.now() + 5000;
  while (!existsSync(accessFile) && Date.now() < deadline) await setImmediate();
  const login = new URL(readFileSync(accessFile, 'utf8').trim());
  const session = await fetch(login, { redirect: 'manual' }), cookie = session.headers.get('set-cookie')!.split(';')[0]!;
  const page = (path: string) => fetch(login.origin + path, { headers: { cookie } });
  const read = (path: string, token: string, headers: Record<string, string> = {}) => fetch(login.origin + path, { headers: { authorization: 'Bearer ' + token, ...headers } });
  const status = await (await page('/api/status')).json();
  const counts = () => [h.binance.calls, h.bybit.calls].map(value => ({ ...value })), before = counts();
  const pageLogs = await (await page('/api/logs/problems?limit=1')).json();
  for (let mask = 1; mask < 8; mask++) {
    const scopes = READ_SCOPES.filter((_, bit) => mask & (1 << bit));
    const { token } = tokens.generate({ name: scopes.join('-'), scopes });
    const res = await read('/api/status', token);
    assert.equal(res.status, scopes.includes('system') ? 200 : 403, scopes.join(','));
    if (res.ok) {
      const view = await res.json() as { feishu: { recent?: unknown; pending: number }; health: { loops: { lastErrorAt: number | null }[] } };
      assert.equal(view.feishu.pending, 1);
      assert.ok(view.health.loops.some(loop => loop.lastErrorAt !== null), '历史清理首轮失败留下记录');
      if (scopes.includes('portfolio')) {
        assertMasked(status, view, [marker, '***adad', host]);
        assert.ok(JSON.stringify(view).includes(privateText));
      } else {
        assertMasked(status, view, [marker, privateText, loopError, '***adad', host]);
        assert.ok(view.health.loops.every(loop => !Object.hasOwn(loop, 'lastError')), '没有 portfolio 范围时不给循环的错误原文');
      }
    }
    const logRes = await read('/api/logs/problems?limit=1', token);
    assert.equal(logRes.status, scopes.includes('portfolio') ? 200 : 403, scopes.join(','));
    if (logRes.ok) {
      const list = await logRes.json() as { items: { level: string }[] };
      assertMasked(pageLogs, list, [marker, '192.0.2.38']);
      assert.equal(list.items[0]!.level, 'problem');
    }
  }
  const { token } = tokens.generate({ name: '组合', scopes: ['portfolio'] });
  assert.equal((await read('/api/host', token)).status, 403);
  assert.equal((await read('/api/session', token)).status, 403);
  for (const path of ['/api/session/logout', '/api/session/logout-all']) {
    const denied = await fetch(login.origin + path, { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    assert.equal(denied.status, 403);
  }
  assert.equal((await page('/api/session')).status, 200);
  const body = await mcpRead<{ items: { id: string }[] }>(login.origin, token, 'logs', { limit: 1 });
  const older = await (await read('/api/logs?before=' + body.items[0]!.id, token)).json() as { items: { text: string }[] };
  assert.equal(older.items[0]!.text, '普通记录');
  const tag = (await read('/api/logs', token)).headers.get('etag');
  assert.ok(tag);
  assert.equal((await read('/api/logs', token, { 'if-none-match': tag })).status, 304);
  assert.equal((await read('/api/logs?limit=0', token)).status, 400);
  for (const domain of TRADE_REQUEST_DOMAINS) {
    const receipt = await read(TRADE_REQUEST_STATUS_PATH + '?domain=' + domain + '&operation=confirm&requestId=fixture-receipt', token);
    assert.equal(receipt.status, 403, domain);
    assert.equal((await receipt.json() as { code: string }).code, 'read_only');
  }
  for (let i = 0; i < 190; i++) logs.append(marker + '测'.repeat(1800));
  const mediumText = await (await read('/api/logs?limit=40', token)).text();
  assert.ok(Buffer.byteLength(mediumText) > 100 * 1024);
  const bounded = await mcpRead<{ items: { text: string }[]; itemsTrimmedForSize: number }>(login.origin, token, 'logs', { limit: 40 });
  assert.equal(bounded.itemsTrimmedForSize, 40);
  assert.ok(bounded.items.length > 0 && bounded.items.length < 40);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= 90 * 1024);
  assert.ok(!bounded.items.some(row => row.text.includes(marker)));
  const large = await read('/api/logs?limit=200', token, { 'accept-encoding': 'gzip', 'if-none-match': tag });
  assert.equal(large.status, 413);
  assert.equal(large.headers.get('content-encoding'), null);
  assert.ok(!(await large.text()).includes(marker));
  assert.deepEqual(counts(), before);
  assert.equal(deliveries, 0);
});
