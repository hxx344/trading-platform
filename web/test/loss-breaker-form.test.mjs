import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConfigBody,
  buildReleaseBody,
  configFingerprint,
  lossBreakerRiskLevel,
  lossText,
  nextThresholdAfterRelease,
  parseLimitInput,
  parseLossBreakerView,
  releaseConfirmText,
  sourceCoverageLabel,
  sourceCoverageTone,
  sourceNetText,
  LOSS_BREAKER_STATUS_TONE,
  writeAnswered,
} from '../src/overview/loss-breaker-form.ts';
import { RequestIds } from '../src/shared/request-ids.ts';

const baseView = {
  status: 'monitoring', revision: 3, limitUsd: 100, lossUsd: 20, thresholdUsd: 100, day: '2026-12-20',
  evaluatedAt: 1, stale: false, covered: 1, total: 1, sources: [], trip: null, baselineUsd: null, error: null, events: [],
};

test('上限输入：范围、两位小数与千分位', () => {
  assert.deepEqual(parseLimitInput('100'), { ok: true, value: 100 });
  assert.deepEqual(parseLimitInput(' 1,250.5 '), { ok: true, value: 1250.5 });
  assert.equal(parseLimitInput('').ok, false);
  assert.equal(parseLimitInput('0.5').ok, false);
  assert.equal(parseLimitInput('1.234').ok, false);
  assert.equal(parseLimitInput('-5').ok, false);
  assert.equal(parseLimitInput('1e3').ok, false);
  assert.equal(parseLimitInput('10000001').ok, false);
  assert.deepEqual(parseLimitInput('10000000'), { ok: true, value: 10_000_000 });
});

test('请求体与接口字段一一对应，解除必须带 confirm: true', () => {
  assert.deepEqual(buildConfigBody({ enabled: true, limitUsd: 100, revision: 2 }, 'rid'), { enabled: true, limitUsd: 100, revision: 2, requestId: 'rid' });
  assert.deepEqual(buildReleaseBody({ tripId: 't1', revision: 5 }, 'rid'), { tripId: 't1', revision: 5, requestId: 'rid', confirm: true });
});

test('结果未知沿用原编号，内容变化或明确答复后换号', async () => {
  let n = 0;
  const ids = new RequestIds(() => `id-${++n}`);
  const input = { enabled: true, limitUsd: 100, revision: 2 };
  const seen = [];
  const send = fail => rid => { seen.push(rid); if (fail) throw fail; return Promise.resolve('ok'); };
  await assert.rejects(ids.run('config', configFingerprint(input), send(new TypeError('Failed to fetch')), writeAnswered));
  const gateway = Object.assign(new Error('bad gateway'), { status: 504 });
  await assert.rejects(ids.run('config', configFingerprint(input), send(gateway), writeAnswered));
  await ids.run('config', configFingerprint(input), send(null), writeAnswered);
  assert.deepEqual(seen, ['id-1', 'id-1', 'id-1']);
  await ids.run('config', configFingerprint({ ...input, limitUsd: 200 }), send(null), writeAnswered);
  assert.equal(seen.at(-1), 'id-2');
  const conflict = Object.assign(new Error('changed'), { status: 409, code: 'config_changed' });
  await assert.rejects(ids.run('config', configFingerprint(input), send(conflict), writeAnswered));
  await ids.run('config', configFingerprint(input), send(null), writeAnswered);
  assert.notEqual(seen.at(-1), seen.at(-2), '明确拒绝后同内容也换新编号');
});

test('writeAnswered：服务端 503 业务码算明确答复，代理 503 算结果未知', () => {
  assert.equal(writeAnswered(Object.assign(new Error(''), { status: 503, code: 'loss_breaker_store_unavailable' })), true);
  assert.equal(writeAnswered(Object.assign(new Error(''), { status: 503 })), false);
  assert.equal(writeAnswered(Object.assign(new Error(''), { status: 502 })), false);
  assert.equal(writeAnswered(new DOMException('timeout', 'TimeoutError')), false);
  assert.equal(writeAnswered(Object.assign(new Error(''), { status: 400 })), true);
});

test('来源状态：缺失与未覆盖不显示 0，沿用旧值单独标出，正负方向写明', () => {
  assert.equal(sourceNetText({ coverage: 'missing', netUsd: null }), '缺失');
  assert.equal(sourceNetText({ coverage: 'uncovered', netUsd: null }), '未覆盖');
  assert.equal(sourceNetText({ coverage: 'complete', netUsd: 12.5 }), '盈利 $12.5');
  assert.equal(sourceNetText({ coverage: 'complete', netUsd: -30 }), '亏损 $30');
  assert.equal(sourceCoverageLabel({ coverage: 'complete', stale: true }), '沿用旧值');
  assert.equal(sourceCoverageLabel({ coverage: 'partial', stale: false }), '部分');
  assert.equal(sourceCoverageTone({ coverage: 'missing', stale: false }), 'danger');
  assert.equal(lossText({ lossUsd: -40, status: 'monitoring' }), '净盈利 $40');
  assert.equal(lossText({ lossUsd: 40, status: 'monitoring' }), '净亏损 $40');
  assert.equal(lossText({ lossUsd: null, status: 'partial' }), '缺失（暂无已知来源）');
});

test('状态样式与总览等级：覆盖不全和未知不能显示为正常', () => {
  assert.equal(LOSS_BREAKER_STATUS_TONE.partial, 'warn');
  assert.equal(LOSS_BREAKER_STATUS_TONE.unknown, 'danger');
  assert.equal(LOSS_BREAKER_STATUS_TONE.tripped, 'danger');
  assert.equal(lossBreakerRiskLevel('normal', 'tripped'), 'danger');
  assert.equal(lossBreakerRiskLevel('warn', 'unknown'), 'danger');
  assert.equal(lossBreakerRiskLevel('normal', 'partial'), 'warn');
  assert.equal(lossBreakerRiskLevel('danger', 'monitoring'), 'danger');
  assert.equal(lossBreakerRiskLevel('normal', null), 'normal');
});

test('解除后的触发线：同日再亏一个上限', () => {
  assert.equal(nextThresholdAfterRelease({ lossUsd: 130, limitUsd: 100 }), 230);
  assert.equal(nextThresholdAfterRelease({ lossUsd: -50, limitUsd: 100 }), 100);
  assert.match(releaseConfirmText({ lossUsd: 130, limitUsd: 100, day: '2026-12-20' }), /达到 \$230 才会再次触发/);
});

test('视图校验：未知状态值按状态未知，有熔断记录即为已熔断，缺字段的来源按缺失', () => {
  assert.equal(parseLossBreakerView({ ...baseView, status: 'weird' }).status, 'unknown');
  assert.equal(parseLossBreakerView({ ...baseView, trip: { id: 't', at: 1, lossUsd: 120, thresholdUsd: 100 } }).status, 'tripped');
  const parsed = parseLossBreakerView({ ...baseView, sources: [{ module: 'mev', label: 'MEV', coverage: '???', netUsd: 'x' }] });
  assert.equal(parsed.sources[0].coverage, 'missing');
  assert.equal(parsed.sources[0].netUsd, null);
  assert.throws(() => parseLossBreakerView({ status: 'monitoring' }));
  // 接收端状态：旧主进程不返回该字段，未知取值不能显示为受控
  assert.equal(parseLossBreakerView(baseView).receivers, undefined);
  assert.deepEqual(parseLossBreakerView({ ...baseView, receivers: { dex: 'uncontrolled', mev: '???' } }).receivers, { dex: 'uncontrolled', mev: 'disconnected' });
  assert.throws(() => parseLossBreakerView(null));
});
