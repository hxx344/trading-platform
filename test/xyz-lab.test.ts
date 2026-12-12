import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { createXyzLabReader, snapshotView, type LabSnapshot, type PairResult } from '../src/service/xyz-lab.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const now = Date.UTC(2026, 11, 12, 1);
const symbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
function example(t = now) {
  const pairs: PairResult[] = symbols.map(symbol => ({
    symbol, samples: 45, gaps: 0, signals: 3, entries: 1, netUsd: -1.25, drawdownUsd: 1.5,
  }));
  const replay = { kind: 'replay' as const, version: 3, from: t - 100_000, to: t - 40_000, pairs };
  const speed = { kind: 'performance' as const, version: 4, from: t - 70_000, to: t - 30_000, samples: 23, beforeMs: 14.5, afterMs: 9 };
  return {
    schema: 1, version: 4, startedAt: t - 60_000, segments: 5, bytes: 874, lastSealMs: 0.024,
    stream: { from: t - 15_000, to: t, cpuPercent: 4.2, rssBytes: 4096,
      pairs: symbols.map(symbol => ({ symbol, xyz: 5, io: 6, advances: 7, samples: 2, stale: 0 })) },
    iteration: { revision: 3, at: t - 1000, stage: 'done', published: 5, rounds: [replay, speed] },
  } satisfies LabSnapshot;
}

test('XYZ–IO schema 1 接受运行 v4 已发布 v5 的独立原型摘要，发布号不能回退', () => {
  const input: unknown = JSON.parse(readFileSync(new URL('./fixtures/xyz-lab-v1.json', import.meta.url), 'utf8'));
  const view = snapshotView(input, now);
  assert.deepEqual(view, { now, state: 'ok', snapshot: input });
  const s = view.snapshot!;
  assert.equal(s.version, 4);
  assert.equal(s.iteration!.published, 5);
  assert.equal(snapshotView({ ...s, stream: null, iteration: null }, s.startedAt).state, 'waiting');
  assert.throws(() => snapshotView({ ...s, iteration: { ...s.iteration, revision: 4, published: 4 } }, now, s));
});

test('XYZ–IO 采集与迭代各自按源时间判断，重启后可保留上轮研究', () => {
  const s = example();
  const view = snapshotView(s, now);
  assert.deepEqual(view, { now, state: 'ok', snapshot: s });
  assert.notEqual(view.snapshot!.iteration!.rounds, s.iteration.rounds);
  assert.equal(snapshotView(s, now + 45_000, view.snapshot).state, 'ok');
  assert.equal(snapshotView(s, now + 45_001, view.snapshot).state, 'stale');
  const restart = { ...s, startedAt: now, version: 5, stream: null };
  assert.deepEqual(snapshotView(restart, now + 14_999, view.snapshot), { state: 'waiting', now: now + 14_999, snapshot: restart });
  assert.equal(snapshotView(restart, now + 45_001).state, 'stale');
  const rollback = { ...s, startedAt: s.startedAt - 5000, version: 5 };
  assert.throws(() => snapshotView({ ...rollback, stream: null }, now, view.snapshot));
  const recovered = { ...rollback, stream: { ...s.stream, from: now, to: now + 15_000 } };
  assert.equal(snapshotView(recovered, now + 15_000, view.snapshot).state, 'ok');
  assert.throws(() => snapshotView({ ...recovered, iteration: null }, now + 15_000, view.snapshot));
  for (const invalid of [
    { startedAt: now + 1 }, { startedAt: s.startedAt - 1 }, { stream: null }, { stream: { ...s.stream, to: now + 1 } },
    { stream: { ...s.stream, to: now - 1 } }, { stream: { ...s.stream, from: s.startedAt - 1 } },
    { iteration: null }, { iteration: { ...s.iteration, revision: 2 } }, { iteration: { ...s.iteration, at: now - 2000 } },
    { iteration: { ...s.iteration, at: now + 1 } }, { iteration: { ...s.iteration, revision: 4, published: 4 } },
    { iteration: { ...s.iteration, stage: 'sync' } },
  ]) assert.throws(() => snapshotView({ ...s, ...invalid }, now, view.snapshot));
});

test('XYZ–IO 拒绝额外字段、错位标的、无效窗口和异常数值', () => {
  const s = example(), it = s.iteration, [replay, speed] = it.rounds;
  assert.ok(replay.kind === 'replay' && speed.kind === 'performance');
  const rounds = (round: unknown) => ({ iteration: { ...it, rounds: [round] } });
  const pair = (change: object) => rounds({ ...replay, pairs: [{ ...replay.pairs[0], ...change }, ...replay.pairs.slice(1)] });
  for (const invalid of [
    { schema: 2 }, { version: 0 }, { address: 'private' }, { lastSealMs: -1 }, { bytes: NaN }, { segments: 2.5 },
    { stream: { ...s.stream, pairs: s.stream.pairs.slice(1) } }, { stream: { ...s.stream, cpuPercent: Infinity } },
    { stream: { ...s.stream, pairs: s.stream.pairs.map(p => ({ ...p, advances: 12 })) } },
    { iteration: { ...it, rounds: [replay, { ...replay, to: replay.to - 1 }] } },
    { iteration: { ...it, rounds: [] } }, { iteration: { ...it, rounds: [speed, speed] } },
    { iteration: { ...it, rounds: [speed, replay, { ...speed, to: speed.to + 1 }] } },
    { iteration: { ...it, stage: 'unknown' } }, { iteration: { ...it, rounds: Array(9).fill(speed) } },
    rounds({ ...replay, from: replay.to - 86_400_001 }), rounds({ ...speed, to: speed.from }),
    rounds({ ...speed, to: it.at + 1 }), rounds({ ...speed, afterMs: 0 }), rounds({ ...speed, version: 6 }),
    rounds({ ...speed, path: 'private' }), rounds({ ...replay, pairs: replay.pairs.toReversed() }),
    pair({ symbol: 'DRAM' }), pair({ samples: -1 }), pair({ signals: '2' }), pair({ entries: 4 }),
    pair({ drawdownUsd: -0.01 }), pair({ netUsd: Infinity }), pair({ detail: 'private' }),
  ]) assert.throws(() => snapshotView({ ...s, ...invalid }, now));
});

test('XYZ–IO 缺口、未成交、缺少证据时净收益和回撤同时留空，保留有效的负数和零', () => {
  const s = example(), replay = s.iteration.rounds[0];
  assert.equal(replay.kind, 'replay');
  const changes = [{ gaps: 1 }, { entries: 0 }, { signals: 0, entries: 0 }, { samples: 0, entries: 0 },
    { netUsd: null }, { netUsd: 0, drawdownUsd: 0 }];
  changes.forEach((change, i) => Object.assign(replay.pairs[i], change));
  const result = snapshotView(s, now).snapshot!.iteration!.rounds[0];
  assert.equal(result.kind, 'replay');
  assert.deepEqual(result.pairs.map(p => [p.netUsd, p.drawdownUsd]), [
    [null, null], [null, null], [null, null], [null, null], [null, null], [0, 0], [-1.25, 1.5],
  ]);
});

test('XYZ–IO 只读回环请求合并并发、拒绝重定向及超长正文，断开保留上次合法摘要', async t => {
  const s = example(Date.now()), json = JSON.stringify(s);
  let reply: (res: ServerResponse) => void = res => res.end(json.padEnd(32 * 1024));
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push([req.method, req.url, req.headers['x-xyz-lab']].join(' '));
    res.setHeader('Content-Type', 'application/json');
    reply(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as AddressInfo).port;
  // 只替换目的端口，测试不连接用户服务，也不占用正式端口。
  const get = http.get, options: RequestOptions[] = [];
  t.mock.method(http, 'get', (opts: RequestOptions, callback: (res: IncomingMessage) => void) => {
    options.push(opts);
    return get({ ...opts, port }, callback);
  });
  const read = createXyzLabReader();
  const results = await Promise.all(Array.from({ length: 10 }, read));
  assert.deepEqual(seen, ['GET /v1/progress 1']);
  assert.equal(options[0].hostname, '127.0.0.1');
  assert.equal(options[0].port, 18744);
  assert.equal(options[0].agent, false);
  for (const view of results) {
    assert.equal(view.state, 'ok');
    assert.deepEqual(view.snapshot, s);
  }
  for (const bad of [
    (res: ServerResponse) => res.writeHead(302, { location: '/v1/other' }).end(json),
    (res: ServerResponse) => res.end(json.padEnd(32 * 1024 + 1)),
    (res: ServerResponse) => { res.write(json); res.end(' '.repeat(32 * 1024)); },
    (res: ServerResponse) => res.end('{'),
    (res: ServerResponse) => res.end(JSON.stringify({ ...s, secret: 'private' })),
  ]) {
    reply = bad;
    const result = await read();
    assert.equal(result.state, 'error');
    assert.deepEqual(result.snapshot, s);
  }
  assert.equal(seen.length, 6);
  const controller = new AbortController();
  let deadline = 0;
  const clock = t.mock.method(AbortSignal, 'timeout', (ms: number) => { deadline = ms; return controller.signal; });
  reply = res => { res.write('{'); controller.abort(); };
  const interrupted = await read();
  assert.equal(deadline, 1500);
  assert.equal(interrupted.state, 'offline');
  assert.deepEqual(interrupted.snapshot, s);
  clock.mock.restore();
  reply = res => res.end(json);
  assert.equal((await read()).state, 'ok');
});

test('XYZ–IO 仅允许已登录会话无参数 GET，拒绝全部范围的只读令牌', async t => {
  const h = createHarness();
  let reads = 0;
  const server = createExecutorServer({ executor: h.ex, accessToken: 'test-xyz', log() {},
    readTokens: createReadTokens({ dir: h.dir, log() {} }),
    views: { xyzLab: async () => { reads++; return { now, state: 'offline', snapshot: null }; } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); h.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const path = base + '/api/xyz-lab';
  assert.equal((await fetch(path)).status, 401);
  const login = await fetch(base + '/login?token=test-xyz', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const result = await fetch(base + '/api/read-token/generate', { method: 'POST', headers,
    body: JSON.stringify({ name: 'mcp', scopes: READ_SCOPES }) });
  const { token } = await result.json() as { token: string };
  assert.equal((await fetch(path, { headers: { authorization: 'Bearer ' + token, cookie } })).status, 403);
  assert.equal((await fetch(path + '?host=example.invalid', { headers: { cookie } })).status, 400);
  assert.equal((await fetch(path, { method: 'POST', headers, body: '{}' })).status, 404);
  assert.equal(reads, 0);
  assert.deepEqual(await (await fetch(path, { headers: { cookie } })).json(), { now, state: 'offline', snapshot: null });
  assert.equal(reads, 1);
});

test('空窗口仍有心跳，只有重新收到合格双腿样本才恢复正常', () => {
  const s = example();
  const next = (t: number, xyz: number) => ({ ...s, stream: { ...s.stream, from: t - 15_000, to: t,
    pairs: s.stream.pairs.map(row => ({ ...row, xyz, io: 0, samples: 0, advances: xyz })) } });
  const empty = snapshotView(next(now - 15_000, 0), now);
  assert.equal(empty.state, 'quiet');
  const quiet = snapshotView(next(now, 0), now, empty.snapshot);
  assert.equal(quiet.state, 'quiet');
  assert.equal(snapshotView(next(now, 0), now + 45_001).state, 'stale');
  assert.equal(snapshotView(next(now, 1), now, quiet.snapshot).state, 'unpaired');
  assert.equal(snapshotView(s, now, quiet.snapshot).state, 'ok');
});
