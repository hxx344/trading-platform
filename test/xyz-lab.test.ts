import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type RequestOptions, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import {
  createXyzLabReader, ladderView, snapshotView,
  type LabLadderSnapshot, type LabResearch, type LabSnapshot, type PairResult,
} from '../src/service/xyz-lab.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const now = Date.UTC(2026, 11, 12, 1);
const symbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const v1: LabSnapshot = JSON.parse(readFileSync(new URL('./fixtures/xyz-lab-v1.json', import.meta.url), 'utf8'));
const research: LabResearch = JSON.parse(readFileSync(new URL('./fixtures/xyz-lab-research.json', import.meta.url), 'utf8'));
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
  const view = snapshotView(v1, now);
  assert.deepEqual(view, { now, state: 'ok', snapshot: v1 });
  const s = view.snapshot!;
  assert.equal(s.version, 4);
  assert.equal(s.iteration!.published, 5);
  assert.equal(snapshotView({ ...s, stream: null, iteration: null }, s.startedAt).state, 'waiting');
  assert.throws(() => snapshotView({ ...s, iteration: { ...s.iteration, revision: 4, published: 4 } }, now, s));
});

test('XYZ–IO 按本任轮次核实研究进度，性能、回放和指挥交接各自更新', () => {
  const read = (r: LabResearch) => snapshotView({ ...v1, research: r }, now).snapshot!.research;
  assert.deepEqual(read(research), research);
  assert.notEqual(read(research)?.rows, research.rows);
  const handover = { ...research, phase: 'handover' as const, limit: 2, focus: null };
  assert.deepEqual(read(handover), handover);
  const next = { ...handover, generation: 2, completed: 0, phase: 'idle' as const, trial: null };
  assert.deepEqual(read(next), next);
  const none = { ...next, generation: 1, rows: [] };
  assert.deepEqual(read(none), none);
  // 回放和研究窗口可以分开更新，按七标的合计核对同窗口，性能记录不参与。
  const shifted = { ...research, rows: research.rows.map(row => ({ ...row, to: row.to - 1, samples: 125 })) };
  assert.deepEqual(read(shifted), shifted);
  assert.deepEqual(snapshotView({ ...v1, iteration: null, research }, now).snapshot!.research, research);
  assert.deepEqual(snapshotView({ ...v1, research: null }, now).snapshot, { ...v1, research: null });
  const previous = snapshotView({ ...v1, research }, now).snapshot;
  assert.equal(snapshotView({ ...v1, research: { ...research, focus: null } }, now, previous).snapshot!.research, null);
  assert.equal(snapshotView({ ...v1, research: { ...none, at: now + 1 } }, now + 1, previous).snapshot!.research, null);
  const priorHandover = snapshotView({ ...v1, research: handover }, now).snapshot;
  assert.deepEqual(snapshotView({ ...v1, research: { ...next, at: now + 1 } }, now + 1, priorHandover).snapshot!.research,
    { ...next, at: now + 1 });
  assert.throws(() => snapshotView({ ...v1, research, address: 'private' }, now));
  assert.throws(() => snapshotView({ ...v1, research, iteration: { ...v1.iteration, trial: null } }, now));
});

test('XYZ–IO 拒绝错位轮次、严重时差、未核实文字与多余字段，仅撤下研究扩展', () => {
  const [latest, earlier] = research.rows;
  const change = (fields: object) => ({ rows: [{ ...latest, ...fields }, earlier] });
  for (const invalid of [
    { schema: 2 }, { at: now + 1 }, { generation: 0 }, { generation: 1_000_000 }, { completed: 1 }, { completed: -1 },
    { limit: 0 }, { limit: 1001 }, { limit: 1 }, { limit: 2 }, { phase: 'idle' }, { phase: 'handover', focus: null },
    { phase: 'done' }, { rows: [] }, { rows: Array(7).fill(latest) }, { path: 'private' }, { focus: '密钥' },
    { focus: '观察'.repeat(25) }, { trial: { at: now + 1, state: 'flat' } }, { trial: { ...research.trial, id: 'private' } },
    { at: now - 1, trial: { at: now, state: 'partial' } }, { trial: { at: now, state: 'unknown' } },
    change({ version: 3 }), change({ samples: 13 }), change({ generation: 2 }), change({ round: 1 }),
    change({ from: earlier.to - 1 }), change({ to: now + 1 }), change({ to: latest.from }), change({ samples: 0 }),
    change({ finding: '结'.repeat(181) }), change({ topic: '题'.repeat(49) }), change({ next: '测'.repeat(101) }),
    change({ conclusion: '原始结论' }), change({ finding: '观察 0xabc' }), change({ finding: '编号 12345678' }),
    change({ topic: '检查 APIkey' }), change({ topic: '服务 127.0.0.1' }), change({ next: '复核\n结果' }),
    change({ next: '参数 /tmp' }), change({ next: ' 复核' }), change({ next: 'NVDA' }),
  ]) {
    const view = snapshotView({ ...v1, research: { ...research, ...invalid } }, now);
    assert.deepEqual(view, { now, state: 'ok', snapshot: { ...v1, research: null } }, JSON.stringify(invalid));
  }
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

function exampleLadder(t = now): LabLadderSnapshot {
  return {
    schema: 1, at: t - 500, symbol: 'DRAM', state: 'holding', reason: 'ready', checkedAt: t - 1000,
    rolling: {
      policy: 'carry-v2', samples: 4200, sourceAt: t - 300, book: 'l2', sellXyz: 12.34, buyXyz: -4.56,
      since: t - 3_600_000, peakSell: 18.5, peakBuy: 9.2, reached: 10, cost: 2, moved: 3, submitted: 4,
      fairBasisBp: 1.25, sigmaBp: 6.4, carryBph: 0.45, minsToSettle: 18.5, settleCushionBp: 0.8,
      holdingForFunding: false, confirmCount: 2, cbUntil: null, liqDistPct: 42.5, prepMs: { last: 14.2, p50: 11.8 },
    },
    side: 'sellXyz', layers: 2, bands: { open: [10, 15, 20, 25, 30], close: [-5, 0, 5, 10, 15] },
    cycles: 7, xyzQty: -12.5, ioQty: 12.5, cashUsdc: 45.67, feeUsdc: -3.21, fundingUsdc: 1.89,
    expectedRebateUsdc: 0.54321, selfUsdc: 0.4321, referralUsdc: 0.11111, receivedUsdc: null,
    lastAction: 'open', lastAt: t - 12_000,
  };
}

function exampleV1Ladder(t = now): LabLadderSnapshot {
  return {
    schema: 1, at: t - 400, symbol: 'NVDA', state: 'watching', reason: 'ready', checkedAt: t - 800,
    rolling: {
      policy: 'percentile-v1', samples: 1200, sourceAt: t - 200, book: 'l2Book', sellXyz: 4.5, buyXyz: 2.1,
      since: t - 1_800_000, peakSell: 11.2, peakBuy: 8.7, reached: 5, cost: 1, moved: 1, submitted: 1,
    },
    side: null, layers: 0, bands: { open: [12, 18, 24], close: [2, 5, 8] },
    cycles: 3, xyzQty: 0, ioQty: 0, cashUsdc: 12.5, feeUsdc: -1.2, fundingUsdc: 0.3,
    expectedRebateUsdc: 0.12, selfUsdc: 0.1, referralUsdc: 0.02, receivedUsdc: null,
    lastAction: 'close', lastAt: t - 30_000,
  };
}

function exampleLegacyLadder(t = now): LabLadderSnapshot {
  const { rolling: _rolling, ...rest } = exampleV1Ladder(t);
  return rest;
}

test('XYZ–IO 执行器三代协议白名单校验、5 秒过期与跨代隔离', () => {
  const v2 = exampleLadder();
  assert.deepEqual(ladderView(v2, now), { state: 'ok', snapshot: v2 });
  assert.deepEqual(ladderView(exampleV1Ladder(), now), { state: 'ok', snapshot: exampleV1Ladder() });
  assert.deepEqual(ladderView(exampleLegacyLadder(), now), { state: 'ok', snapshot: exampleLegacyLadder() });

  // carry-v2 允许全部可空遥测字段为 null，以及非单调/负值平仓档位与 5 档
  const v2Nullable = {
    ...v2, symbol: 'AAPL', state: 'waiting', reason: 'holding_for_funding',
    side: null, layers: 5, bands: { open: [8], close: [-100] },
    xyzQty: null, ioQty: null, cashUsdc: null, feeUsdc: null, fundingUsdc: null,
    expectedRebateUsdc: null, selfUsdc: null, referralUsdc: null, lastAction: null, lastAt: null, checkedAt: null,
    rolling: {
      ...v2.rolling!, sourceAt: null, book: null, sellXyz: null, buyXyz: null, since: null,
      peakSell: null, peakBuy: null, fairBasisBp: null, sigmaBp: null, carryBph: null,
      minsToSettle: null, settleCushionBp: null, holdingForFunding: true, confirmCount: 0,
      cbUntil: now + 86_400_000, liqDistPct: null, prepMs: { last: null, p50: null },
    },
  };
  assert.deepEqual(ladderView(v2Nullable, now), { state: 'ok', snapshot: v2Nullable });
  assert.equal(ladderView({ ...v2, rolling: { ...v2.rolling!, prepMs: null } }, now).snapshot?.rolling?.prepMs, null);
  assert.equal(ladderView({ ...v2, reason: 'circuit', bands: null }, now).state, 'ok');
  assert.equal(ladderView({ ...v2, reason: 'liqguard' }, now).state, 'ok');
  // 5000 ms 内正常，5001 ms 标 stale 且保留快照
  assert.equal(ladderView({ ...v2, at: now - 5000 }, now).state, 'ok');
  const stale = ladderView({ ...v2, at: now - 5001 }, now);
  assert.equal(stale.state, 'stale');
  assert.equal(stale.snapshot?.at, now - 5001);

  const v1Sample = exampleV1Ladder();
  const legacySample = exampleLegacyLadder();
  for (const invalid of [
    null, [], { ...v2, schema: 2 }, { ...v2, at: now + 1 }, { ...v2, checkedAt: now + 1 }, { ...v2, lastAt: now + 1 },
    { ...v2, receivedUsdc: 0 }, { ...v2, address: '0x1234' }, { ...v2, symbol: 'BTC' }, { ...v2, state: 'running' },
    { ...v2, reason: 'unknown_reason' }, { ...v2, side: 'long' }, { ...v2, lastAction: 'cancel' },
    { ...v2, layers: 6 }, { ...v2, layers: -1 }, { ...v2, layers: 1.5 }, { ...v2, cycles: -1 },
    { ...v2, cashUsdc: 1e7 + 1 }, { ...v2, xyzQty: Number.NaN }, { ...v2, ioQty: Number.POSITIVE_INFINITY },
    { ...v2, bands: { open: [10], close: [5], extra: [] } },
    { ...v2, bands: { open: [10, 20], close: [5] } },
    { ...v2, bands: { open: [], close: [] } },
    { ...v2, bands: { open: [1, 2, 3, 4, 5, 6], close: [1, 2, 3, 4, 5, 6] } },
    { ...v2, bands: { open: [-101], close: [0] } },
    { ...v2, bands: { open: [1101], close: [0] } },
    { ...v2, rolling: null },
    { ...v2, rolling: { ...v2.rolling!, policy: 'unknown' } },
    { ...v2, rolling: { ...v2.rolling!, secret: 1 } },
    { ...v2, rolling: { ...v2.rolling!, sourceAt: null } }, // sellXyz/buyXyz 仍非空
    { ...v2, rolling: { ...v2.rolling!, sellXyz: null } }, // sourceAt 仍非空
    { ...v2, rolling: { ...v2.rolling!, buyXyz: null } },
    { ...v2, rolling: { ...v2.rolling!, sourceAt: now + 1 } },
    { ...v2, rolling: { ...v2.rolling!, since: now + 1 } },
    { ...v2, rolling: { ...v2.rolling!, reached: 5, cost: 2, moved: 2, submitted: 2 } },
    { ...v2, rolling: { ...v2.rolling!, cbUntil: now + 86_400_001 } },
    { ...v2, rolling: { ...v2.rolling!, minsToSettle: 60.1 } },
    { ...v2, rolling: { ...v2.rolling!, settleCushionBp: 100.1 } },
    { ...v2, rolling: { ...v2.rolling!, holdingForFunding: 'true' } },
    { ...v2, rolling: { ...v2.rolling!, confirmCount: 1001 } },
    { ...v2, rolling: { ...v2.rolling!, prepMs: { last: 1 } } },
    { ...v2, rolling: { ...v2.rolling!, prepMs: { last: -1, p50: 1 } } },
    // 跨代隔离：v1 与 legacy 拒绝 v2 专属标的、原因、档位与字段
    { ...v1Sample, symbol: 'DRAM' },
    { ...v1Sample, reason: 'circuit' },
    { ...v1Sample, reason: 'liqguard' },
    { ...v1Sample, reason: 'holding_for_funding' },
    { ...v1Sample, layers: 4 },
    { ...v1Sample, bands: { open: [5, 10, 15, 20], close: [1, 2, 3, 4] } },
    { ...v1Sample, bands: { open: [10, 10], close: [1, 2] } },
    { ...v1Sample, bands: { open: [10, 20], close: [2, 10] } },
    { ...v1Sample, rolling: { ...v1Sample.rolling!, samples: 3601 } },
    { ...v1Sample, rolling: { ...v1Sample.rolling!, fairBasisBp: 1 } },
    { ...legacySample, symbol: 'DRAM' },
    { ...legacySample, bands: { open: [10, 20], close: [2, 5] } },
  ]) {
    assert.throws(() => ladderView(invalid, now), JSON.stringify(invalid));
  }
});

test('XYZ–IO 只读回环双路并发合并、拒绝重定向及超长正文，单路断开互不阻断且保留上次合法摘要', async t => {
  const baseNow = Date.now();
  const s = example(baseNow), json = JSON.stringify(s);
  const ladderSnap = exampleLadder(baseNow), ladderJson = JSON.stringify(ladderSnap);
  let reply: (res: ServerResponse) => void = res => res.end(json.padEnd(32 * 1024));
  let ladderReply: (res: ServerResponse) => void = res => res.end(ladderJson.padEnd(16 * 1024));
  const seen: string[] = [];
  const ladderSeen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push([req.method, req.url, req.headers['x-xyz-lab'], req.headers['x-xyz-research']].join(' '));
    res.setHeader('Content-Type', 'application/json');
    reply(res);
  });
  const ladderServer = http.createServer((req, res) => {
    ladderSeen.push([req.method, req.url, req.headers['x-xyz-lab'], req.headers['x-xyz-research'] ?? '-'].join(' '));
    res.setHeader('Content-Type', 'application/json');
    ladderReply(res);
  });
  server.listen(0, '127.0.0.1');
  ladderServer.listen(0, '127.0.0.1');
  await Promise.all([once(server, 'listening'), once(ladderServer, 'listening')]);
  t.after(() => {
    server.closeAllConnections(); server.close();
    ladderServer.closeAllConnections(); ladderServer.close();
  });
  const port = (server.address() as AddressInfo).port;
  const ladderPort = (ladderServer.address() as AddressInfo).port;
  // 只替换目的端口，测试不连接用户服务，也不占用正式端口。
  const get = http.get, options: RequestOptions[] = [];
  t.mock.method(http, 'get', (opts: RequestOptions, callback: (res: IncomingMessage) => void) => {
    options.push(opts);
    const targetPort = opts.port === 18744 ? port : opts.port === 18745 ? ladderPort : -1;
    assert.ok(targetPort > 0, 'unexpected loopback port: ' + String(opts.port));
    return get({ ...opts, port: targetPort }, callback);
  });
  const read = createXyzLabReader();
  const results = await Promise.all(Array.from({ length: 10 }, read));
  assert.deepEqual(seen, ['GET /v1/progress 1 1']);
  assert.deepEqual(ladderSeen, ['GET /v1/ladder 1 -']);
  const progressOpt = options.find(o => o.port === 18744);
  const ladderOpt = options.find(o => o.port === 18745);
  assert.ok(progressOpt && ladderOpt);
  for (const opt of [progressOpt, ladderOpt]) {
    assert.equal(opt.hostname, '127.0.0.1');
    assert.equal(opt.agent, false);
    assert.equal(opt.maxHeaderSize, 4096);
  }
  for (const view of results) {
    assert.equal(view.state, 'ok');
    assert.deepEqual(view.snapshot, s);
    assert.deepEqual(view.ladder, { state: 'ok', snapshot: ladderSnap });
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
    assert.deepEqual(result.ladder, { state: 'ok', snapshot: ladderSnap });
  }
  assert.equal(seen.length, 6);
  assert.equal(ladderSeen.length, 6);

  // 18745 故障与超限隔离：18744 正常，18745 保留上次合法快照
  reply = res => res.end(json);
  for (const badLadder of [
    (res: ServerResponse) => res.writeHead(302, { location: '/v1/other' }).end(ladderJson),
    (res: ServerResponse) => res.writeHead(403).end(ladderJson),
    (res: ServerResponse) => res.end(ladderJson.padEnd(16 * 1024 + 1)),
    (res: ServerResponse) => { res.write(ladderJson); res.end(' '.repeat(16 * 1024)); },
    (res: ServerResponse) => res.end('{'),
    (res: ServerResponse) => res.end(JSON.stringify({ ...ladderSnap, address: 'private' })),
  ]) {
    ladderReply = badLadder;
    const result = await read();
    assert.equal(result.state, 'ok');
    assert.deepEqual(result.snapshot, s);
    assert.deepEqual(result.ladder, { state: 'error', snapshot: ladderSnap });
  }
  // 18745 过期判断
  const staleSnap = { ...ladderSnap, at: baseNow - 10_000 };
  ladderReply = res => res.end(JSON.stringify(staleSnap));
  assert.deepEqual((await read()).ladder, { state: 'stale', snapshot: staleSnap });

  // 18744 中断超时时，18745 仍可独立刷新到新快照
  const newerLadder = exampleLadder(Date.now());
  newerLadder.layers = 3;
  ladderReply = res => res.end(JSON.stringify(newerLadder));
  const controller = new AbortController();
  let deadlines: number[] = [];
  const clock = t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    deadlines.push(ms);
    return deadlines.length === 1 ? controller.signal : new AbortController().signal;
  });
  reply = res => { res.write('{'); controller.abort(); };
  const interrupted = await read();
  assert.deepEqual(deadlines, [1500, 1500]);
  assert.equal(interrupted.state, 'offline');
  assert.deepEqual(interrupted.snapshot, s);
  assert.deepEqual(interrupted.ladder, { state: 'ok', snapshot: newerLadder });
  clock.mock.restore();

  reply = res => res.end(json);
  assert.equal((await read()).state, 'ok');
  const fresh = { ...research, at: s.startedAt, completed: 0, rows: [], trial: null };
  const older = { ...fresh, at: fresh.at - 1 };
  reply = res => res.end(JSON.stringify({ ...s, research: fresh }));
  assert.deepEqual((await read()).snapshot?.research, fresh);
  reply = res => res.end(JSON.stringify({ ...s, research: older }));
  for (let i = 0; i < 2; i++) assert.deepEqual((await read()).snapshot, { ...s, research: null });
  reply = res => res.end(JSON.stringify({ ...s, research: fresh }));
  assert.deepEqual((await read()).snapshot?.research, fresh);
  reply = res => res.end(JSON.stringify({ ...s, startedAt: s.startedAt + 1, research: older }));
  assert.deepEqual((await read()).snapshot?.research, older);

  // 关闭 18745 端口，18744 仍保持正常，18745 标记 offline 并保留上次合法快照
  ladderServer.closeAllConnections();
  await new Promise<void>(resolve => ladderServer.close(() => resolve()));
  const afterClose = await read();
  assert.equal(afterClose.state, 'ok');
  assert.deepEqual(afterClose.ladder, { state: 'offline', snapshot: newerLadder });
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

test('XYZ–IO 已核实的历史轮次与单次测时状态各有独立的核对依据', () => {
  const previous = snapshotView({ ...v1, research }, now).snapshot!;
  const at = now + 5000;
  const change = (delta: Partial<LabResearch>) => snapshotView({ ...v1, research: { ...research, at, ...delta } },
    at, previous).snapshot?.research;
  const [last, prior] = research.rows;
  const firstRead = (version: number) => snapshotView({ ...v1,
    research: { ...research, rows: [last, { ...prior, version }] } }, now).snapshot!;
  assert.equal(firstRead(5).research?.rows[1]?.version,5);
  assert.deepEqual(firstRead(6),{ ...v1,research:null });
  const trial = research.trial!;
  assert.equal(change({trial:{state:'flat',at:trial.at-1}}),null);
  assert.equal(change({trial:{state:'flat',at:trial.at}}),null);
  assert.equal(change({trial:{state:'partial',at}})?.trial?.state,'partial');
  for (const delta of [{version:4},{from:prior.from+1},{to:prior.to+1},{samples:prior.samples+1}]) {
    assert.equal(change({rows:[last,{...prior,...delta}]}),null);
  }
  assert.equal(change({rows:[last,{...prior,next:'继续检查数据缺口'}]})?.rows[1]?.next,'继续检查数据缺口');
  assert.equal(change({completed:3,rows:[{...last,round:3},last,prior]}),null);
  assert.equal(change({completed:3,rows:[{...last,round:3,from:now,to:at},last,prior]})?.completed,3);
  assert.equal(change({limit:research.limit+1}),null);
  const reused = Array.from({length:6},(_,i)=>({...last,round:8-i,from:now-(i+1)*5000,to:now-i*5000}));
  assert.equal(change({completed:8,rows:reused}),null);
  const hidden = snapshotView({ ...v1, research: {...research,at,trial:null} }, at, previous).snapshot!;
  assert.equal(hidden.research?.trial,null);
  const after = { ...research, at:at+1, trial:{state:'flat',at:trial.at-1} };
  assert.equal(snapshotView({ ...v1,research:after }, at+1,hidden,hidden.research,trial).snapshot?.research,null);
});

test('XYZ–IO 校验失败输出节流脱敏路径日志，绝不泄漏原始值或凭据，且离线静默', async () => {
  const s = example(now), ladderSnap = {
    schema: 1, at: now - 500, symbol: 'DRAM', state: 'holding', reason: 'ready', checkedAt: now - 1000,
    rolling: {
      policy: 'carry-v2', samples: 120, sourceAt: now - 400, book: 'l2', sellXyz: 10, buyXyz: -2,
      since: now - 60_000, peakSell: 15, peakBuy: 5, reached: 3, cost: 0, moved: 0, submitted: 0,
      prepMs: { last: 8, p50: 7 },
    },
    side: 'sellXyz', layers: 1, bands: { open: [10, 15], close: [0, 5] },
    cycles: 1, xyzQty: -1, ioQty: 1, cashUsdc: 5, feeUsdc: -1, fundingUsdc: 0,
    expectedRebateUsdc: null, selfUsdc: null, referralUsdc: null, receivedUsdc: null,
    lastAction: 'open', lastAt: now - 1000,
  };
  let clock = now;
  const logs: string[] = [];
  let progressNext: unknown = { ...s, research: { ...research, completed: 999 } };
  let ladderNext: unknown = { ...ladderSnap, rolling: { ...ladderSnap.rolling, prepMs: { last: 8, p50: -9 } } };
  const read = createXyzLabReader({
    now: () => clock,
    log: line => logs.push(line),
    readJson: async port => {
      const value = port === 18744 ? progressNext : ladderNext;
      if (value instanceof Error) throw value;
      return value;
    },
  });

  const v = await read();
  assert.equal(v.state, 'ok');
  assert.equal(v.snapshot?.research, null);
  assert.equal(v.ladder?.state, 'error');
  assert.ok(logs.some(line => line.includes('/v1/ladder') && line.includes('rolling.prepMs.p50:')));
  assert.ok(logs.some(line => line.includes('/v1/progress.research') && line.includes('research')));

  // 同类错误 5 分钟内节流不刷屏；跨过 5 分钟后再次记录
  await read();
  assert.equal(logs.length, 2);
  clock += 5 * 60_000;
  await read();
  assert.equal(logs.length, 4);

  // 未知字段名/凭据特征与 JSON SyntaxError 绝不泄露原始内容，离线错误不记日志
  logs.length = 0;
  clock += 10_000;
  progressNext = Object.assign(new Error('offline'), { code: 'ECONNREFUSED' });
  ladderNext = { ...ladderSnap, privateApiKeyLeak: 'sk_live_0123456789abcdef' };
  await read();
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0]!, /privateApiKeyLeak|sk_live_/);
  assert.match(logs[0]!, /包含不支持的字段/);

  clock += 10_000;
  ladderNext = new SyntaxError("Unexpected token 'x', \"{\"secretToken\":\"abc\"}\" is not valid JSON");
  const tolerated = await (createXyzLabReader({
    now: () => clock,
    log: line => { logs.push(line); throw new Error('stderr busy'); },
    readJson: async port => port === 18744 ? example(clock) : Promise.reject(ladderNext),
  }))();
  assert.equal(tolerated.state, 'ok');
  assert.equal(tolerated.ladder?.state, 'error');
  assert.match(logs.at(-1)!, /JSON 解析失败/);
  assert.doesNotMatch(logs.at(-1)!, /secretToken/);
});
