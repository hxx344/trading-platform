import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';

import { ContractError } from '../src/contracts.ts';
import type { ModuleRequest } from '../src/module-routes.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { collectDailyLoss, dailySourceOf, type DailyLossReport, type DailyLossSource } from '../src/service/analytics/daily-loss.ts';
import type { StrategyAttributionRow } from '../src/service/analytics/types.ts';
import { RISK_CONTROL_DB_FILE } from '../src/service/kill-switch.ts';
import { lossBreakerRoutes } from '../src/service/loss-breaker-http.ts';
import { beijingDay, createLossBreaker, type LossBreaker } from '../src/service/loss-breaker.ts';

const NOON = Date.UTC(2026, 11, 27, 4); // 北京时间 12:00
const DAY = 86_400_000;

const source = (netUsd: number | null, module: DailyLossSource['module'] = 'apyx-exec', coverage: DailyLossSource['coverage'] = netUsd === null ? 'missing' : 'complete'): DailyLossSource =>
  ({ module, label: module, coverage, netUsd, note: null });

interface Setup {
  dir: string;
  at: number;
  sources: DailyLossSource[];
  alerts: string[];
  opened: LossBreaker[];
  collect(start: number): Promise<DailyLossReport>;
  start(): LossBreaker;
  enable(breaker: LossBreaker, limitUsd?: number): Promise<void>;
  lose(breaker: LossBreaker, usd: number): Promise<void>;
  release(breaker: LossBreaker): ReturnType<LossBreaker['view']>;
  db(): DatabaseSync;
}

function setup(t: TestContext): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'tp-loss-breaker-'));
  const s: Setup = {
    dir,
    at: NOON,
    sources: [source(0)],
    alerts: [],
    opened: [],
    collect: async () => ({ sources: s.sources }),
    start() {
      const breaker = createLossBreaker({ dir, now: () => s.at });
      breaker.bindCollector(start => s.collect(start));
      breaker.bindAlert(key => { s.alerts.push(key); });
      s.opened.push(breaker);
      return breaker;
    },
    async enable(breaker: LossBreaker, limitUsd = 100) {
      breaker.configure({ enabled: true, limitUsd, revision: breaker.view().revision, requestId: randomUUID() });
      await breaker.evaluate();
    },
    async lose(breaker: LossBreaker, usd: number) {
      s.sources = [source(-usd)];
      await breaker.evaluate();
    },
    release(breaker: LossBreaker) {
      const view = breaker.view();
      return breaker.release({ tripId: view.trip!.id, revision: view.revision, requestId: randomUUID(), confirm: true });
    },
    db: () => new DatabaseSync(join(dir, RISK_CONTROL_DB_FILE)),
  };
  t.after(() => {
    for (const item of s.opened) item.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return s;
}
const code = (expected: string, status: number) => (error: unknown) =>
  error instanceof ContractError && error.code === expected && error.status === status;

test('北京时间零点切换统计日', () => {
  const midnight = Date.UTC(2026, 11, 26, 16);
  assert.deepEqual(beijingDay(midnight - 1), { key: '2026-12-26', startMs: midnight - DAY });
  assert.deepEqual(beijingDay(midnight), { key: '2026-12-27', startMs: midnight });
});

test('默认关闭：不统计、不拦开仓', async t => {
  const s = setup(t);
  let calls = 0;
  s.collect = async () => { calls++; return { sources: [source(-1e6)] }; };
  const breaker = s.start();
  await breaker.evaluate();
  assert.equal(calls, 0);
  assert.equal(breaker.openBlock(), null);
  assert.equal(breaker.view().status, 'disabled');
});

test('未达触发线不拦，刚好达到就锁存并只告警一次；盈亏回升不自动解除', async t => {
  const s = setup(t);
  const breaker = s.start();
  await s.enable(breaker);
  await s.lose(breaker, 99.99);
  assert.equal(breaker.openBlock(), null);
  assert.equal(breaker.view().status, 'monitoring');
  await s.lose(breaker, 100);
  assert.throws(() => breaker.assertOpenAllowed(), code('loss_breaker_open', 409));
  await s.lose(breaker, 0);
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  assert.equal(s.alerts.length, 1);
  assert.equal(breaker.view().events.filter(item => item.kind === 'tripped').length, 1);
});

test('各策略盈亏相抵后再比较', async t => {
  const s = setup(t);
  const breaker = s.start();
  await s.enable(breaker);
  s.sources = [source(-150), source(60, 'options')];
  await breaker.evaluate();
  assert.equal(breaker.view().lossUsd, 90);
  assert.equal(breaker.openBlock(), null);
});

test('重启、跨日、改上限都不解除，熔断期间不能关闭', async t => {
  const s = setup(t);
  let breaker = s.start();
  await s.enable(breaker);
  await s.lose(breaker, 120);
  breaker.close();
  s.at += DAY;
  s.sources = [source(0)];
  breaker = s.start();
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  await breaker.evaluate();
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  assert.equal(s.alerts.length, 1, '重启后不重复告警');
  const { revision } = breaker.view();
  assert.throws(() => breaker.configure({ enabled: false, limitUsd: 100, revision, requestId: randomUUID() }), code('loss_breaker_open', 409));
  breaker.configure({ enabled: true, limitUsd: 1000, revision, requestId: randomUUID() });
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
});

test('同日解除后再亏一个上限才触发，次日恢复为上限', async t => {
  const s = setup(t);
  let breaker = s.start();
  await s.enable(breaker);
  await s.lose(breaker, 130);
  s.release(breaker);
  assert.equal(breaker.view().thresholdUsd, 230);
  await breaker.evaluate();
  assert.equal(breaker.openBlock(), null, '解除后不立即再次锁存');
  breaker.close();
  breaker = s.start();
  await s.lose(breaker, 229);
  assert.equal(breaker.openBlock(), null);
  await s.lose(breaker, 230);
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  s.release(breaker);
  s.at += DAY;
  s.sources = [source(0)];
  await breaker.evaluate();
  assert.equal(breaker.view().thresholdUsd, 100);
});

test('来源中断沿用当日最后有效值并标出，次日不沿用', async t => {
  const s = setup(t);
  let breaker = s.start();
  await s.enable(breaker);
  await s.lose(breaker, 80);
  breaker.close();
  breaker = s.start();
  s.sources = [source(null), source(-30, 'options')];
  await breaker.evaluate();
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open', '重启后仍计入中断来源的 80');
  assert.deepEqual([breaker.view().sources[0]!.stale, breaker.view().sources[0]!.netUsd], [true, -80]);
  s.release(breaker);
  s.at += DAY;
  s.sources = [source(null)];
  await breaker.evaluate();
  const view = breaker.view();
  assert.deepEqual([view.lossUsd, view.status, view.covered, view.sources[0]!.netUsd], [null, 'partial', 0, null]);
});

test('读取失败或超过 5 分钟没有统计时显示覆盖不全', async t => {
  const s = setup(t);
  const breaker = s.start();
  await s.enable(breaker);
  assert.equal(breaker.view().status, 'monitoring');
  s.at += 6 * 60_000;
  assert.deepEqual([breaker.view().status, breaker.view().stale], ['partial', true]);
  s.collect = async () => { throw new Error('boom'); };
  await breaker.evaluate();
  assert.equal(breaker.view().status, 'partial');
  assert.match(breaker.view().error!, /boom/);
});

test('统计期间改了设置或跨日，丢弃该轮结果', async t => {
  for (const change of ['config', 'day'] as const) {
    const s = setup(t);
    const breaker = s.start();
    await s.enable(breaker);
    let finish!: (value: DailyLossReport) => void;
    s.collect = () => new Promise(resolve => { finish = resolve; });
    const running = breaker.evaluate();
    if (change === 'day') s.at += DAY;
    else breaker.configure({ enabled: true, limitUsd: 500, revision: breaker.view().revision, requestId: randomUUID() });
    finish({ sources: [source(-300)] });
    await running;
    assert.equal(breaker.openBlock(), null, change);
  }
});

test('触发后首次落盘失败：内存先拦住，恢复后补写状态、事件且重启仍熔断', async t => {
  const s = setup(t);
  let breaker = s.start();
  await s.enable(breaker);
  const db = s.db();
  db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON loss_breaker_state BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  await s.lose(breaker, 200);
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  assert.match(breaker.view().error!, /disk full/);
  assert.throws(() => s.release(breaker), code('loss_breaker_store_unavailable', 503));
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open', '解除没有落盘就不生效');
  db.exec('DROP TRIGGER refuse');
  db.close();
  await breaker.evaluate();
  assert.equal(breaker.view().events.filter(item => item.kind === 'tripped').length, 1);
  breaker.close();
  breaker = s.start();
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  assert.equal(s.alerts.length, 1);
});

test('状态库打不开或记录损坏时为状态未知并拦开仓，修好后自动恢复', async t => {
  const s = setup(t);
  let breaker = s.start();
  await s.enable(breaker);
  breaker.close();
  const db = s.db();
  const { json } = db.prepare('SELECT json FROM loss_breaker_state').get() as { json: string };
  db.prepare('UPDATE loss_breaker_state SET json = ?').run('{"enabled":false}');
  breaker = s.start();
  assert.equal(breaker.view().status, 'unknown');
  assert.throws(() => breaker.assertOpenAllowed(), code('loss_breaker_unknown', 409));
  assert.throws(() => breaker.configure({ enabled: true, limitUsd: 1, revision: 0, requestId: randomUUID() }), code('loss_breaker_store_unavailable', 503));
  db.prepare('UPDATE loss_breaker_state SET json = ?').run(json);
  db.close();
  await breaker.evaluate();
  assert.equal(breaker.openBlock(), null);

  const broken = setup(t);
  writeFileSync(join(broken.dir, RISK_CONTROL_DB_FILE), 'not a database'.repeat(100));
  assert.equal(broken.start().openBlock()?.code, 'loss_breaker_unknown');
});

test('并发保存只成功一次；同编号同内容重放，不同内容拒绝', async t => {
  const s = setup(t);
  const breaker = s.start();
  const body = { enabled: true, limitUsd: 100, revision: 0, requestId: randomUUID() };
  const first = breaker.configure(body);
  assert.equal(breaker.configure(body).revision, first.revision);
  assert.throws(() => breaker.configure({ ...body, limitUsd: 200 }), code('request_conflict', 409));
  assert.throws(() => breaker.configure({ ...body, limitUsd: 200, requestId: randomUUID() }), code('config_changed', 409));
  for (const limitUsd of [0, 0.5, 10_000_001, 1.234, Number.NaN, '100']) {
    assert.throws(() => breaker.configure({ ...body, limitUsd, revision: 1, requestId: randomUUID() }), code('invalid_input', 400));
  }
});

test('解除须再次确认且对应当前熔断', async t => {
  const s = setup(t);
  const breaker = s.start();
  await s.enable(breaker);
  await s.lose(breaker, 100);
  const { trip, revision } = breaker.view();
  assert.throws(() => breaker.release({ tripId: trip!.id, revision, requestId: randomUUID(), confirm: false }), code('confirm_required', 400));
  assert.throws(() => breaker.release({ tripId: randomUUID(), revision, requestId: randomUUID(), confirm: true }), code('config_changed', 409));
  const body = { tripId: trip!.id, revision, requestId: randomUUID(), confirm: true };
  breaker.release(body);
  await s.lose(breaker, 200);
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open');
  breaker.release(body);
  assert.equal(breaker.openBlock()?.code, 'loss_breaker_open', '重放旧的解除请求不能解除新的熔断');
});

test('来源状态：缺净额不当 0，模拟盘与未启用不计入', () => {
  const row = (patch: Partial<StrategyAttributionRow>) =>
    ({ module: 'options', label: '期权', enabled: true, paperOnly: false, dataQuality: 'complete', tradeCount: 1, netPnlUsd: -5, notes: [], ...patch }) as StrategyAttributionRow;
  assert.equal(dailySourceOf(row({ paperOnly: true })), null);
  assert.equal(dailySourceOf(row({ enabled: false })), null);
  assert.deepEqual(pick(dailySourceOf(row({}))), ['complete', -5]);
  assert.deepEqual(pick(dailySourceOf(row({ netPnlUsd: null }))), ['missing', null]);
  assert.deepEqual(pick(dailySourceOf(row({ dataQuality: 'unavailable' }))), ['missing', null]);
  assert.deepEqual(pick(dailySourceOf(row({ dataQuality: 'partial' }))), ['partial', -5]);
  assert.deepEqual(pick(dailySourceOf(row({ tradeCount: 0, netPnlUsd: null, dataQuality: 'partial' }))), ['complete', 0]);
  assert.deepEqual(pick(dailySourceOf(row({ module: 'dex-scalp' }))), ['uncovered', null]);
  function pick(item: DailyLossSource | null) { return [item!.coverage, item!.netUsd]; }
});

test('启用的未覆盖模块逐项列出', async () => {
  const { sources } = await collectDailyLoss({ oilEnabled: true, crossExState: () => ({}) }, NOON - DAY, NOON);
  assert.deepEqual(sources.filter(item => item.coverage === 'uncovered').map(item => item.module), ['crossex', 'oil']);
  assert.ok(sources.every(item => item.coverage !== 'uncovered' || item.netUsd === null));
});

test('接口只对登录会话开放，写入口需要 risk 二次验证', async t => {
  const s = setup(t);
  const routes = lossBreakerRoutes(() => s.start());
  const request = (access: string, path: string) => ({ access, url: new URL(`http://x${path}`), readJson: async () => ({}) }) as unknown as ModuleRequest;
  for (const route of routes) {
    const path = route.path as string;
    await assert.rejects(async () => route.handle(request('read', path)), code('read_only', 403));
    await assert.rejects(async () => route.handle(request('session', `${path}?a=1`)), code('invalid_query', 400));
    if (route.method !== 'POST') continue;
    assert.equal(classifyHighRiskWrite('POST', path)?.category, 'risk_quota');
    assert.equal(stepUpScope(path), 'risk');
  }
  const [state] = lossBreakerRoutes(() => undefined);
  await assert.rejects(async () => state!.handle(request('session', '/api/risk/loss-breaker')), code('loss_breaker_unavailable', 503));
});
