import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import type { AiRunResult, AiRunner } from '../src/ai/agy-runner.ts';
import { dailyReportHttp } from '../src/daily-report/http.ts';
import {
  DEFAULT_DAILY_REPORT_SETTINGS,
  chinaDueAt,
  nextScheduledAt,
  parseDailyReportOutput,
  type DailyReportOutput,
} from '../src/daily-report/schema.ts';
import { createDailyReportService } from '../src/daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../src/daily-report/store.ts';

const VALID_HOOK = 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-efgh-ijkl-999988887777';

function validOutput(reportDate = '2026-12-08', overrides: Partial<DailyReportOutput> = {}): DailyReportOutput {
  return {
    reportDate,
    overallStatus: 'healthy',
    headline: '全平台运行稳定，总净值小幅增长',
    executiveSummary: '调整后总净值较前日增加 800 USD，所有已启用模块与依赖连接保持正常。',
    netWorthSummary: '净值增加主要由持仓浮盈贡献，无异常资金流。',
    yesterdayComparison: '无历史日报基线，已建立今日基准。',
    systemHealth: { status: 'healthy', summary: '主机负载与进程延迟正常', highlights: ['CPU 14%'] },
    strategySections: [{ module: 'ASTER 配对', status: 'healthy', summary: '无 ADL 与受阻划转', keyMetrics: ['已启用 2'] }],
    marketAndNews: { summary: '资金费率平稳', opportunities: ['BTC 跨所年化 12%'], newsHighlights: ['宏观平稳'] },
    actionItems: [],
    riskNotes: '暂无紧急风险，常规留意盘口深度。',
    ...overrides,
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 3_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > end) throw new Error('waitUntil timeout');
    await new Promise(r => setTimeout(r, 10));
  }
}

test('UTC+8 12:00 定时调度：预热、准点触发、防重发、超宽限窗顺延、失败退避重试与凭据过期暂停恢复', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-sched-'));
  // Start at 2026-12-08 11:55 UTC+8
  let clock = chinaDueAt('2026-12-08', 11, 55);
  const store = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));

  const faultAlerts: string[] = [];
  const feishuPosts: { url: string; body: Record<string, unknown> }[] = [];
  let nextResult: () => Promise<AiRunResult> = async () => ({
    ok: true,
    output: validOutput('2026-12-08'),
    durationMs: 20,
  });

  const runner: AiRunner = {
    provider: 'agy-stub',
    bin: 'agy-stub',
    run: () => nextResult(),
  };

  const service = createDailyReportService({
    store,
    dir,
    runner,
    collectors: {
      asset: {
        state: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-service-1', snapshots: { last: '2026-12-08' } }),
        ledger: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-service-1', summary: { valuation: { total: 100_800, partial: false }, measures: { held: 100_800, withdrawn: 0, adjusted: 100_800 } } }),
        dailyChanges: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-service-1', today: '2026-12-08', days: [{ date: '2026-12-08', previousDate: '2026-12-07', gapDays: 1, previousAdjusted: 100_000, adjusted: 100_800, change: 800, heldChange: 800, withdrawnChange: 0, partial: false, sources: [], attribution: { cashFlows: { knownNetUsd: 0 }, knownPositionChange: 800, unexplained: 0 } }] }),
      },
    },
    fetchImpl: async (url, init) => {
      feishuPosts.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    },
    notifyFault: text => faultAlerts.push(text),
    now: () => clock,
    manualCooldownMs: 0,
    warmupMs: 60_000,
  });
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Configure dedicated robot and enable schedule at 12:00 UTC+8
  await service.saveRobot({ webhook: VALID_HOOK, secret: 'daily-sec-1' });
  const testReply = await service.testRobot();
  assert.equal(testReply.ok, true);
  assert.equal(feishuPosts.length, 1);
  assert.equal(feishuPosts[0]!.url, VALID_HOOK);
  assert.ok(typeof feishuPosts[0]!.body.sign === 'string');

  const saved = service.saveSettings({
    expectedRevision: 0,
    ...DEFAULT_DAILY_REPORT_SETTINGS,
    enabled: true,
    scheduleHourUtc8: 12,
    scheduleMinuteUtc8: 0,
  });
  assert.equal(saved.revision, 1);

  // Stale expectedRevision rejected with 409 config_changed
  assert.throws(
    () => service.saveSettings({ expectedRevision: 0, ...DEFAULT_DAILY_REPORT_SETTINGS, enabled: false }),
    err => err instanceof ContractError && err.status === 409 && err.code === 'config_changed',
  );

  // Before 12:00 UTC+8 -> does not trigger
  clock = chinaDueAt('2026-12-08', 11, 59);
  await service.tick();
  assert.equal(service.view().runs.length, 0);

  // At 12:00 UTC+8 -> triggers once, delivers signed Feishu card, updates memory
  clock = chinaDueAt('2026-12-08', 12, 0);
  await service.tick();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 1);
  const view1 = service.view();
  assert.equal(view1.latest?.reportDate, '2026-12-08');
  assert.equal(view1.latest?.deliveryStatus, 'sent');
  assert.equal(view1.memory.lastReportDate, '2026-12-08');
  assert.equal(feishuPosts.length, 2);

  // Same day tick does not re-trigger
  clock = chinaDueAt('2026-12-08', 12, 10);
  await service.tick();
  assert.equal(service.view().runs.length, 1);

  // Next day missed beyond 2h grace window (14:30 UTC+8) -> skipped, nextRunAt moves to 12-10
  clock = chinaDueAt('2026-12-09', 14, 30);
  await service.tick();
  assert.equal(service.view().runs.length, 1);
  assert.equal(nextScheduledAt(clock, 12, 0, '2026-12-08'), chinaDueAt('2026-12-10', 12, 0));

  // Day 10: first scheduled attempt fails -> retries once after 5 min backoff -> succeeds
  clock = chinaDueAt('2026-12-10', 12, 0);
  nextResult = async () => ({ ok: false, kind: 'timeout', message: 'agy 超时', durationMs: 50 });
  await service.tick();
  await waitUntil(() => service.view().running === null && service.view().runs.length === 2);
  assert.equal(service.view().runs[0]!.status, 'failed');
  // nextRunAt reflects 5 min retry backoff rather than jumping to tomorrow
  assert.equal(service.view().nextRunAt, clock + 5 * 60_000);

  // 2 min later: still inside 5 min backoff -> does not retry yet
  clock = chinaDueAt('2026-12-10', 12, 2);
  await service.tick();
  assert.equal(service.view().runs.length, 2);

  // 6 min later: retries and succeeds; even if model returns drifted reportDate, server pins it to 2026-12-10
  clock = chinaDueAt('2026-12-10', 12, 6);
  nextResult = async () => ({ ok: true, output: validOutput('2025-01-01'), durationMs: 25 });
  await service.tick();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 2);
  assert.equal(service.view().latest?.reportDate, '2026-12-10');
  assert.equal(service.view().latest?.output.reportDate, '2026-12-10');

  // Auth expired disables schedule and emits one deduplicated fault alert; manual success restores auth
  nextResult = async () => ({ ok: false, kind: 'auth_expired', message: 'agy 凭据已过期', durationMs: 10 });
  service.refresh();
  await waitUntil(() => service.view().running === null && !service.view().auth.ok);
  assert.equal(service.view().settings.enabled, false);
  assert.equal(faultAlerts.length, 1);

  // Another auth_expired in same episode does not duplicate alert
  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().runs.length === 5);
  assert.equal(faultAlerts.length, 1);

  // Manual run succeeds -> auth restored
  nextResult = async () => ({ ok: true, output: validOutput('2026-12-10', { headline: '手动恢复成功' }), durationMs: 15 });
  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().auth.ok);
  assert.equal(service.view().auth.ok, true);
});

test('单飞互斥、按 runId 取消、未配机器人跳过与重发，以及 HTTP 只读令牌 403 守卫', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-flow-'));
  const store = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));

  let mode: 'block' | 'ok' = 'block';
  const runner: AiRunner = {
    provider: 'agy-stub',
    bin: 'agy-stub',
    run: req => new Promise<AiRunResult>(resolve => {
      if (mode === 'ok') {
        resolve({ ok: true, output: validOutput('2026-12-08'), durationMs: 5 });
        return;
      }
      const onAbort = () => resolve({ ok: false, kind: 'cancelled', message: '分析已取消', durationMs: 5 });
      if (req.signal.aborted) { onAbort(); return; }
      req.signal.addEventListener('abort', onAbort, { once: true });
    }),
  };

  let sentCount = 0;
  let feishuShouldFail = false;
  let sentCard = '';
  const service = createDailyReportService({
    store,
    dir,
    runner,
    collectors: {},
    fetchImpl: async (_url, init) => {
      sentCount += 1;
      sentCard = String(init?.body);
      if (feishuShouldFail) return new Response(JSON.stringify({ code: 19021, msg: 'sign match fail' }), { status: 200 });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    },
    manualCooldownMs: 0,
    warmupMs: 0,
  });
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const started = service.refresh();
  assert.equal(started.started, true);
  // Concurrent trigger rejected with 409 busy
  assert.throws(() => service.refresh(), err => err instanceof ContractError && err.status === 409 && err.code === 'daily_report_busy');
  // Wrong runId cancel rejected with 409 mismatch
  assert.throws(() => service.cancel({ runId: 'wrong-id' }), err => err instanceof ContractError && err.status === 409 && err.code === 'run_mismatch');
  // Correct runId cancels
  service.cancel({ runId: started.runId });
  await waitUntil(() => service.view().running === null);
  assert.equal(service.view().runs[0]!.status, 'cancelled');

  // Without robot configured: report archives with deliveryStatus = 'skipped'
  mode = 'ok';
  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 1);
  const reportId = service.view().latest!.id;
  assert.equal(service.view().latest!.deliveryStatus, 'skipped');
  assert.equal(sentCount, 0);

  // Resend without robot -> 400; missing report -> 404
  await assert.rejects(
    service.resendReport(reportId),
    err => err instanceof ContractError && err.status === 400 && err.code === 'robot_not_configured',
  );
  await assert.rejects(
    service.resendReport('missing12345'),
    err => err instanceof ContractError && err.status === 404,
  );

  // Configure robot, fail resend -> 502 and persists deliveryStatus='failed'
  await service.saveRobot({ webhook: VALID_HOOK });
  feishuShouldFail = true;
  await assert.rejects(
    service.resendReport(reportId),
    err => err instanceof ContractError && err.status === 502,
  );
  assert.equal(service.getReport(reportId).deliveryStatus, 'failed');
  assert.ok(service.getReport(reportId).deliveryError);

  // #256 历史日报原样留存，读取和重发都不可认定旧版混合数为实盘净额。
  const archived = store.getReport(reportId)!;
  archived.facts.pnlAttribution = [{ module: 'exdivArb', label: '除息套利', window: '累计已实现',
    realizedUsd: 120, unrealizedUsd: null, netUsd: 120, fundingUsd: null }];
  store.saveReport(archived);
  assert.equal(service.view().latest?.facts.pnlAttribution?.[0]?.netUsd, null);
  assert.equal(service.getReport(reportId).facts.pnlAttribution?.[0]?.netUsd, null);

  // Resend succeeds -> upgrades to 'sent'
  feishuShouldFail = false;
  const resent = await service.resendReport(reportId);
  assert.equal(resent.deliveryStatus, 'sent');
  assert.equal(resent.facts.pnlAttribution?.[0]?.netUsd, null);
  assert.match(sentCard, /旧版混合口径/);
  assert.doesNotMatch(sentCard, /(?:毛额|净额)[^\d]{0,5}120/);
  assert.equal(store.getReport(reportId)?.facts.pnlAttribution?.[0]?.netUsd, 120);
  assert.equal(sentCount, 2);

  // HTTP module refuses read-token access on every route
  const http = dailyReportHttp(service);
  const getRoute = http.routes.find(r => r.method === 'GET' && r.path === '/api/daily-report')!;
  assert.throws(
    () => getRoute.handle({
      url: new URL('http://127.0.0.1/api/daily-report'),
      method: 'GET',
      params: [],
      signal: new AbortController().signal,
      readJson: async () => ({}),
      guardReply: () => undefined,
      access: 'read-token',
    }),
    err => err instanceof ContractError && err.status === 403 && err.code === 'read_only',
  );
});

test('预热窗口拦截、手动冷却 409、运行中关闭 sendFeishu 重读生效与损坏库 503 降级', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-edge-'));
  let clock = chinaDueAt('2026-12-08', 12, 0);
  const store = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));
  let releaseRunner!: () => void;
  let holdRunner = false;
  let holdFeishu = false;
  let releaseFeishu!: () => void;
  let feishuCalls = 0;

  const service = createDailyReportService({
    store,
    dir,
    runner: {
      provider: 'agy-stub',
      bin: 'agy-stub',
      run: async () => {
        if (holdRunner) {
          await new Promise<void>(r => { releaseRunner = r; });
        }
        return { ok: true, output: validOutput('2026-12-08'), durationMs: 10 };
      },
    },
    collectors: {},
    fetchImpl: async (_url, init) => {
      feishuCalls += 1;
      if (holdFeishu) {
        await new Promise<void>((resolve, reject) => {
          releaseFeishu = resolve;
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    },
    now: () => clock,
    warmupMs: 60_000,
    manualCooldownMs: 15_000,
  });
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  await service.saveRobot({ webhook: VALID_HOOK });
  service.saveSettings({
    expectedRevision: 0,
    ...DEFAULT_DAILY_REPORT_SETTINGS,
    enabled: true,
    sendFeishu: true,
  });

  // Started at 12:00 with warmupMs=60_000 -> suppressed at +30s, triggers at +61s
  clock += 30_000;
  await service.tick();
  assert.equal(service.view().runs.length, 0);
  clock += 31_000;
  holdFeishu = true;
  const tickPromise = service.tick();
  // While first delivery is still in-flight, concurrent resend for same reportId must be rejected (409)
  await waitUntil(() => typeof releaseFeishu === 'function' && service.view().latest !== null);
  const inflightId = service.view().latest!.id;
  await assert.rejects(
    service.resendReport(inflightId),
    err => err instanceof ContractError && err.status === 409 && err.code === 'delivery_in_progress',
  );
  holdFeishu = false;
  releaseFeishu();
  await tickPromise;
  await waitUntil(() => service.view().running === null && service.view().reports.length === 1);
  assert.equal(service.view().latest?.deliveryStatus, 'sent');
  assert.equal(feishuCalls, 1);

  // Manual trigger then immediate second manual trigger hits 409 cooldown
  clock += 1_000;
  holdRunner = true;
  service.refresh();
  // While running, operator disables sendFeishu -> completion re-reads latest setting and skips push
  service.saveSettings({
    expectedRevision: 1,
    ...DEFAULT_DAILY_REPORT_SETTINGS,
    enabled: true,
    sendFeishu: false,
  });
  await waitUntil(() => typeof releaseRunner === 'function');
  releaseRunner();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 2);
  assert.equal(service.view().latest?.deliveryStatus, 'skipped');
  assert.equal(feishuCalls, 1);

  assert.throws(
    () => service.refresh(),
    err => err instanceof ContractError && err.status === 409 && err.code === 'daily_report_cooldown',
  );

  // Corrupt SQLite database degrades cleanly to available=false / 503 without throwing on open
  const corruptDir = mkdtempSync(join(tmpdir(), 'tp-dr-corrupt-'));
  t.after(() => rmSync(corruptDir, { recursive: true, force: true }));
  writeFileSync(join(corruptDir, DAILY_REPORT_DATABASE), 'not-a-valid-sqlite-header');
  const badStore = openDailyReportStore(join(corruptDir, DAILY_REPORT_DATABASE), { log: () => {} });
  assert.equal(badStore.available, false);
  assert.ok(badStore.error);
  const degraded = createDailyReportService({
    store: badStore,
    dir: corruptDir,
    runner: { provider: 'stub', bin: 'stub', run: async () => ({ ok: true, output: {}, durationMs: 1 }) },
    collectors: {},
  });
  assert.equal(degraded.view().available, false);
  assert.throws(() => degraded.refresh(), err => err instanceof ContractError && err.status === 503);
  await degraded.close();
  badStore.close();
});

test('v2 极简空串解析契约与两日端到端记忆快照/追踪项持久化', async t => {
  // 1) parseDailyReportOutput accepts v2 silent empty strings and attaches formatVersion: 2 + normalized issueKey
  const quietParsed = parseDailyReportOutput({
    reportDate: '2026-12-08',
    overallStatus: 'healthy',
    headline: '今日净值微增，无新增异常',
    executiveSummary: '',
    netWorthSummary: '',
    yesterdayComparison: '',
    systemHealth: { status: 'healthy', summary: '', highlights: [] },
    strategySections: [],
    marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
    actionItems: [
      { priority: 'medium', title: '确认异常', detail: '核查详情', issueKey: '  dex:single_leg  ' },
      { priority: 'low', title: '常规留意', detail: '观察即可', issueKey: '' },
    ],
    riskNotes: '',
  });
  assert.equal(quietParsed.formatVersion, 2);
  assert.equal(quietParsed.executiveSummary, '');
  assert.equal(quietParsed.systemHealth.summary, '');
  assert.equal(quietParsed.riskNotes, '');
  assert.equal(quietParsed.actionItems[0]!.issueKey, 'dex:single_leg');
  assert.equal('issueKey' in quietParsed.actionItems[1]!, false);

  // Missing required keys (rollback safety for v0.285.0) are strictly rejected
  assert.throws(() => parseDailyReportOutput({
    reportDate: '2026-12-08',
    overallStatus: 'healthy',
    headline: '缺字段测试',
    executiveSummary: '',
    netWorthSummary: '',
    yesterdayComparison: '',
    systemHealth: { status: 'healthy', summary: '', highlights: [] },
    strategySections: [],
    marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
    actionItems: [],
    // riskNotes omitted
  }), /riskNotes/);

  // 2) End-to-end two-day service run persists metricsSnapshot, prevDayMetricsSnapshot, and trackedItems
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-v2-e2e-'));
  const store = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));
  let clock = chinaDueAt('2026-12-08', 12, 0);
  let reviewCount = 1;
  const service = createDailyReportService({
    store,
    dir,
    runner: {
      provider: 'agy-stub',
      bin: 'agy-stub',
      run: async () => ({
        ok: true,
        output: {
          reportDate: '2026-12-08',
          overallStatus: reviewCount > 0 ? 'warning' : 'healthy',
          headline: reviewCount > 0 ? '原油待核对 1 条' : '旧项已消除，今日无事',
          executiveSummary: '',
          netWorthSummary: '',
          yesterdayComparison: '',
          systemHealth: { status: 'healthy', summary: '', highlights: [] },
          strategySections: [],
          marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
          actionItems: [],
          riskNotes: '',
        },
        durationMs: 10,
      }),
    },
    collectors: {
      dualLeg: () => ({ rules: { reviewCount, blockedCount: 0 } }),
    },
    now: () => clock,
    manualCooldownMs: 0,
    warmupMs: 0,
  });
  t.after(async () => {
    await service.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 1);
  const mem1 = service.view().memory;
  assert.equal(mem1.metricsSnapshot?.reportDate, '2026-12-08');
  assert.equal(mem1.metricsSnapshot?.dualLeg?.oilReviewRules, 1);
  assert.equal(mem1.trackedItems.some(item => item.key === 'oil:review_rules'), true);

  // Day 2: reviewCount drops to 0 -> prevDayMetricsSnapshot preserved as 12-08 and issue resolved
  clock = chinaDueAt('2026-12-09', 12, 0);
  reviewCount = 0;
  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 2);
  const mem2 = service.view().memory;
  assert.equal(mem2.prevDayMetricsSnapshot?.reportDate, '2026-12-08');
  assert.equal(mem2.metricsSnapshot?.reportDate, '2026-12-09');
  assert.equal(mem2.trackedItems.some(item => item.key === 'oil:review_rules'), false);
});

test('服务归档与重启校验（#210）：资产三读持续跨代错配时绝不以 ok 落盘混合净值，重启重载仍保持 unavailable', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-dr-gen-archive-'));
  const dbFile = join(dir, DAILY_REPORT_DATABASE);
  const store = openDailyReportStore(dbFile);
  const clock = chinaDueAt('2026-12-08', 12, 0);
  let capturedPrompt = '';
  const service = createDailyReportService({
    store,
    dir,
    runner: {
      provider: 'agy-stub',
      bin: 'agy-stub',
      run: async req => {
        capturedPrompt = req.prompt;
        return { ok: true, output: validOutput('2026-12-08'), durationMs: 10 };
      },
    },
    collectors: {
      asset: {
        state: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-A', snapshots: { last: '2026-12-08' } }),
        ledger: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-A', summary: { valuation: { total: 1000, partial: false }, measures: { held: 900, withdrawn: 100, adjusted: 1000 } } }),
        dailyChanges: async () => ({ imported: true, importedAt: '2026-12-08T02:00:00Z', generation: 'gen-B', today: '2026-12-08', days: [{ date: '2026-12-08', previousDate: '2026-12-07', gapDays: 1, previousAdjusted: 900, adjusted: 1000, change: 100, heldChange: 100, withdrawnChange: 0, partial: false, sources: [], attribution: { cashFlows: { knownNetUsd: 0 }, knownPositionChange: 100, unexplained: 0 } }] }),
      },
    },
    now: () => clock,
    manualCooldownMs: 0,
    warmupMs: 0,
  });
  let reopened: ReturnType<typeof openDailyReportStore> | null = null;
  t.after(async () => {
    await service.close();
    store.close();
    reopened?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  service.refresh();
  await waitUntil(() => service.view().running === null && service.view().reports.length === 1);
  const latest = service.view().latest!;
  assert.equal(latest.facts.netWorth.status, 'unavailable');
  assert.equal(latest.facts.netWorth.adjustedUsd, null);
  assert.equal(latest.facts.netWorth.dailyChangeUsd, null);
  assert.equal(latest.facts.sources.find(s => s.id === 'asset')?.status, 'unavailable');
  assert.ok(capturedPrompt.includes('本次读取失败'), '提示词必须明确标示资产账本本次读取失败');
  assert.equal(service.view().memory.metricsSnapshot?.netWorth, undefined, '记忆基线绝不记录混合净值');

  // 模拟进程重启：重新打开 daily-report.sqlite 核对归档事实保持 unavailable
  await service.close();
  store.close();
  reopened = openDailyReportStore(dbFile);
  const archived = reopened.getReport(latest.id);
  assert.ok(archived);
  assert.equal(archived.facts.netWorth.status, 'unavailable');
  assert.equal(archived.facts.netWorth.adjustedUsd, null);
  assert.equal(archived.facts.sources.find(s => s.id === 'asset')?.status, 'unavailable');
});
