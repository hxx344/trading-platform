import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { snapshotView } from '../src/service/xyz-lab.ts';
import { PORT, PROGRESS_PORT, LAB_SYMBOLS, exportServer, progressServer, progressState,
  type Round, type Update } from '../tools/varlighter/reference-capture.ts';
import { openSpool } from '../tools/varlighter/reference-spool.ts';
import { replayRound, reportWindow } from '../tools/varlighter/lab-report.ts';

const host = '100.74.2.1', peer = '100.74.2.2', loopback = '127.0.0.1';
const initial: Update = { revision: 0, published: 4, stage: 'sync', round: null };
const started = Date.now() - 300_000;

function fixture(t: TestContext) {
  const dir = makeTempDir('iteration-');
  const spool = openSpool(dir, 4);
  t.after(() => { try { spool.close(); } finally { removeTempDir(dir); } });
  let stats: Record<string, unknown> | undefined;
  const restart = () => progressState(dir, 4, spool.reader, () => stats);
  const local = restart();
  return { dir, spool, restart, local, setStats(v: Record<string, unknown>) { stats = v; },
    server: exportServer(dir, 4, host, peer, spool.reader, undefined, local, () => true),
    platform: progressServer(local) };
}

// 同一份真实处理器，模拟不同来源地址，避免打开正式端口。
async function call(server: Server, args: {
  local?: boolean; remote?: string; url?: string; post?: unknown; origin?: string; len?: number; hostHeader?: string; complete?: boolean;
} = {}) {
  const dest = args.local ? loopback : host, from = args.local ? loopback : peer;
  const body = args.post === undefined ? undefined : Buffer.from(JSON.stringify(args.post));
  const req = Object.assign(Readable.from(body ? [body] : []), {
    url: args.url ?? (body ? '/v1/result' : '/v1/progress'), method: body ? 'POST' : 'GET',
    complete: args.complete ?? true, aborted: false,
    headers: { host: args.hostHeader ?? dest + ':' + (args.local ? PROGRESS_PORT : PORT), 'x-xyz-lab': '1', origin: args.origin,
      'content-type': 'application/json', 'content-length': String(args.len ?? body?.length ?? 0) },
    socket: { localAddress: dest, remoteAddress: args.remote ?? from },
  });
  let status = 200;
  const chunks: Buffer[] = [];
  const res = Object.assign(new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } }), {
    setHeader() {}, writeHead(code: number) { status = code; return this; },
  });
  const done = finished(res);
  server.emit('request', req, res);
  await done;
  const raw = Buffer.concat(chunks).toString();
  return { status, raw, data: raw ? JSON.parse(raw) : null };
}

test('回环只输出七个标的摘要。拒绝原片、回传、非本机、Origin 和主机名替换', async t => {
  const { server, platform, setStats, local } = fixture(t);
  const first = await call(platform, { local: true });
  assert.equal(snapshotView(first.data, Date.now()).state, 'waiting');
  const from = first.data.startedAt;
  const legs = Object.fromEntries(LAB_SYMBOLS.flatMap(s => [['xyz:' + s, { messages: 4, advances: 3, value: 'secret' }],
    ['io:' + s, { messages: 2, advances: 2 }]]));
  setStats({ from, to: from + 15_000, elapsedMs: 15_000, cpuSystemUs: 50_000, cpuUserUs: 100_000, rssBytes: 1e8,
    legs: { ...legs, 'private.address': { messages: 1 } },
    pairs: Object.fromEntries(LAB_SYMBOLS.map(s => ['xyz:' + s + '|entropy:' + s, { samples: 2, gaps: { stale: 11 } }])) });
  assert.equal(local.update(initial), 200);
  const result = await call(platform, { local: true });
  assert.deepEqual(result.data, (await call(server)).data);
  assert.doesNotMatch(result.raw, /secret|private|address|\.gz|\.json|100\.74/);
  const view = snapshotView(result.data, from + 15_001);
  assert.equal(view.state, 'ok');
  assert.equal(view.snapshot!.stream!.cpuPercent, 1);
  assert.deepEqual(view.snapshot!.stream!.pairs[0], { symbol: 'NVDA', xyz: 4, io: 2, advances: 5, samples: 2, stale: 11 });
  for (const args of [{ url: '/v1/index' }, { url: '/v1/segments/a' }, { post: initial }, { remote: peer },
    { origin: 'http://example.test' }, { hostHeader: 'example.test:18744' }]) {
    assert.equal((await call(platform, { ...args, local: true })).status, 403);
  }
});

test('只接受指定设备的短完整回传，丢应答重发幂等，迟到和恶意字段不覆盖，重启保留', async t => {
  const { server, local, restart } = fixture(t);
  const put = async (post: unknown) => (await call(server, { post })).status;
  for (const options of [{ remote: '100.74.2.3' }, { origin: 'http://example.test' }, { hostHeader: 'localhost' }]) {
    assert.equal((await call(server, { ...options, post: initial })).status, 403);
  }
  assert.equal((await call(server, { post: initial, len: 4097 })).status, 413);
  assert.equal((await call(server, { post: initial, complete: false })).status, 400);
  assert.equal(await put({ ...initial, private: 42 }), 400);
  assert.equal(await put({ ...initial, stage: 'other' }), 400);
  assert.equal(await put(initial), 200);
  assert.equal(await put(initial), 200);
  assert.equal(await put({ ...initial, stage: 'blocked' }), 409);
  const speed = { kind: 'performance', version: 3, from: started, to: started + 1000,
    samples: 7, beforeMs: 25, afterMs: 4 } as const;
  const completed = { ...initial, stage: 'done', revision: 1, round: speed };
  for (const round of [{ ...speed, extra: 'private' }, { ...speed, beforeMs: -2 }, { ...speed, from: 0 },
    { ...speed, to: Date.now() + 50_000 }, { ...speed, version: 5 }, null]) {
    assert.equal(await put({ ...completed, round }), 400);
  }
  assert.equal(await put(completed), 200);
  assert.equal(await put(completed), 200);
  assert.equal(await put(initial), 409);
  assert.equal(await put({ ...completed, revision: 2, round: { ...speed, to: started + 900 } }), 409);
  assert.equal(await put({ ...completed, revision: 2, published: 3 }), 409);
  assert.equal(local.view().iteration!.revision, 2);
  assert.deepEqual(restart().view().iteration, local.view().iteration);
  for (let i = 2; i < 15; i++) assert.equal(await put({ ...completed, revision: i, round: { ...speed, to: speed.to + i } }), 200);
  const restored = restart().view();
  assert.equal(restored.iteration!.rounds.length, 8);
  assert.equal(restored.iteration!.rounds[0].to, speed.to + 14);
  assert.deepEqual(snapshotView(restored, Date.now()).snapshot, restored);
});

test('展示回放使用当前运行期完整分片、固定参数和真实接收时间，缺口与无开仓不虚构收益', async t => {
  const { dir, spool, local } = fixture(t);
  spool.write({ kind: 'connect', observedAt: started });
  const at = started + 500;
  spool.write({ kind: 'sample', observedAt: at, receivedAt: at, decisionAt: at, t: at, ratio: 1, symbol: 'xyz:MU|entropy:MU',
    aReceivedAt: at, bReceivedAt: at, aDepthAt: at - 10, bDepthAt: at - 10, aAt: at - 10, bAt: at - 10,
    aBid1k: 99, aAsk1k: 101, bBid1k: 100, bAsk1k: 102, aBid0: 99, aAsk0: 101, bBid0: 100, bAsk0: 102 });
  spool.write({ kind: 'gap', observedAt: at + 1000, symbol: 'xyz:MU|entropy:MU', reason: 'stale' });
  spool.close();
  const init = { startedAt: started, lastTo: started + 1, version: 4, localReady: true, revision: 1 };
  const result = { latest: spool.reader.index().files.at(-1), storage: dir, version: 4,
    serverAt: Date.now(), remaining: 0, truncated: false } as Parameters<typeof reportWindow>[1];
  const { from, to } = reportWindow(init, result);
  assert.equal(from, started + 1);
  assert.equal(reportWindow({ ...init, startedAt: started - 120_000_000, lastTo: null }, result).from, to - 86_400_000);
  assert.equal(to, at + 1001);
  for (const extra of [{ remaining: 1 }, { truncated: true }, { latest: null }, { version: 5 }, { serverAt: started }]) {
    assert.throws(() => reportWindow(init, { ...result, ...extra }));
  }
  assert.throws(() => reportWindow({ ...init, lastTo: to }, result));
  assert.throws(() => replayRound(dir, from, to, 3));
  const replay = replayRound(dir, from, to, 4);
  assert.equal(replay.kind, 'replay');
  assert.equal(replay.pairs[4].samples, 1);
  assert.equal(replay.pairs[4].gaps, 1);
  assert.ok(replay.pairs.every(p => !p.signals && p.netUsd === null && p.drawdownUsd === null));
  const done = (round: Round) => local.update({ ...initial, stage: 'done', round });
  const fake = (change: object): Round => ({ ...replay, pairs: replay.pairs.map((p, i) => i === 4 ? { ...p, ...change } : p) });
  for (const change of [{ netUsd: 0, drawdownUsd: 0 }, { netUsd: -1, drawdownUsd: 2, signals: 1, entries: 1 },
    { symbol: 'NVDA' }, { address: 'private' }, { entries: 1 }]) assert.throws(() => done(fake(change)));
  assert.equal(done(replay), 200);
  assert.deepEqual(snapshotView(local.view(), Date.now()).snapshot!.iteration!.rounds[0], replay);
});

test('展示记录异常时拒绝覆盖并保留原片，采集与索引仍独立工作', t => {
  const { dir, spool, restart } = fixture(t);
  const file = join(dir, 'progress-v1.json');
  writeFileSync(file, 'damaged');
  const next = restart();
  assert.equal(next.update(initial), 503);
  assert.equal(next.view().iteration, null);
  spool.write({ kind: 'connect', observedAt: started });
  spool.close();
  assert.equal(next.view().segments, 1);
  assert.equal(readFileSync(file, 'utf8'), 'damaged');
});
