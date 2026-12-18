import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dailyDraftDirty,
  dailyMarketHeading,
  dailySettingsToDraft,
  emptyRobotDraft,
  formatChinaDateTime,
  formatDuration,
  formatPct,
  formatScheduleUtc8,
  formatUsd,
  hasDailyMarketContent,
  isDailyReportQuiet,
  parseDailyRobotDraft,
  parseDailySettingsDraft,
  partitionDailyStrategySections,
  sortDailyActionItems,
  sortDailyStrategySections,
} from '../web/src/daily-report/daily-report-form.ts';
import { parseRoute } from '../web/src/route-parse.ts';
import { breadcrumbOf, entryOf, navEntries } from '../web/src/workspace-nav.ts';
import { DEFAULT_DAILY_REPORT_SETTINGS, parseDailyReportSettingsInput } from '../src/daily-report/schema.ts';

test('前端每日汇报表单纯函数：草稿比对、定时/模型校验、独立机器人校验与路由归属', () => {
  const base = { ...DEFAULT_DAILY_REPORT_SETTINGS };
  const draft = dailySettingsToDraft(base);
  assert.equal(dailyDraftDirty(draft, base), false);
  assert.equal(dailyDraftDirty({ ...draft, enabled: true }, base), true);
  // Empty minute/hour/timeout must be treated as dirty rather than coerced via Number('') === 0
  assert.equal(dailyDraftDirty({ ...draft, scheduleMinuteUtc8: '' }, base), true);
  assert.equal(dailyDraftDirty({ ...draft, scheduleHourUtc8: '' }, base), true);
  assert.equal(dailyDraftDirty({ ...draft, timeoutSeconds: '' }, base), true);

  const okSettings = parseDailySettingsDraft({ ...draft, enabled: true, scheduleHourUtc8: '12', scheduleMinuteUtc8: '00' }, 3);
  assert.equal(okSettings.ok, true);
  if (okSettings.ok) {
    assert.equal(okSettings.body.expectedRevision, 3);
    assert.equal(okSettings.body.scheduleHourUtc8, 12);
    assert.equal(okSettings.body.scheduleMinuteUtc8, 0);
    // Dual-end contract: frontend payload passes backend validator identically
    const parsedBackend = parseDailyReportSettingsInput(okSettings.body);
    assert.equal(parsedBackend.expectedRevision, 3);
    assert.equal(parsedBackend.settings.enabled, true);
    assert.equal(parsedBackend.settings.scheduleHourUtc8, 12);
    assert.equal(parsedBackend.settings.scheduleMinuteUtc8, 0);
  }

  assert.equal(parseDailySettingsDraft({ ...draft, scheduleHourUtc8: '25' }, 0).ok, false);
  assert.equal(parseDailySettingsDraft({ ...draft, scheduleMinuteUtc8: '60' }, 0).ok, false);
  assert.equal(parseDailySettingsDraft({ ...draft, timeoutSeconds: '30' }, 0).ok, false);
  assert.equal(parseDailySettingsDraft({ ...draft, model: 'bad model!' }, 0).ok, false);

  // Robot draft validation
  const rEmpty = emptyRobotDraft(false, false);
  assert.equal(parseDailyRobotDraft(rEmpty, false).ok, false);
  assert.equal(parseDailyRobotDraft({ ...rEmpty, webhook: 'https://evil.test/hook/1234567890' }, false).ok, false);

  const rOk = parseDailyRobotDraft({
    ...rEmpty,
    webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-efgh-9999',
    secret: 'sec-123',
  }, false);
  assert.equal(rOk.ok, true);

  const rKeep = parseDailyRobotDraft({ webhook: '', secret: '', keepWebhook: true, secretMode: 'clear' }, true, true);
  assert.equal(rKeep.ok, true);
  if (rKeep.ok) {
    assert.deepEqual(rKeep.body, { keepWebhook: true, clearSecret: true });
  }
  // Reject keepSecret when robot currently has no secret
  assert.equal(parseDailyRobotDraft({ webhook: '', secret: '', keepWebhook: true, secretMode: 'keep' }, true, false).ok, false);
  // Reject keepWebhook when unconfigured
  assert.equal(parseDailyRobotDraft({ webhook: '', secret: '', keepWebhook: true, secretMode: 'set' }, false, false).ok, false);

  // Severity sorting helpers preserve stable tie order
  const actions = sortDailyActionItems([
    { priority: 'low', title: 'L1', detail: 'd' },
    { priority: 'high', title: 'H1', detail: 'd' },
    { priority: 'medium', title: 'M1', detail: 'd' },
    { priority: 'high', title: 'H2', detail: 'd' },
  ]);
  assert.deepEqual(actions.map(a => a.title), ['H1', 'H2', 'M1', 'L1']);

  const sections = sortDailyStrategySections([
    { module: 'OK', status: 'healthy', summary: 's', keyMetrics: [] },
    { module: 'WARN', status: 'warning', summary: 's', keyMetrics: [] },
    { module: 'CRIT', status: 'critical', summary: 's', keyMetrics: [] },
    { module: 'ATTN', status: 'attention', summary: 's', keyMetrics: [] },
  ]);
  assert.deepEqual(sections.map(s => s.module), ['CRIT', 'WARN', 'ATTN', 'OK']);

  // Formatters
  assert.equal(formatScheduleUtc8(12, 0), '12:00 UTC+8');
  assert.equal(formatChinaDateTime(Date.UTC(2026, 11, 8, 4, 5, 0)), '2026-12-08 12:05');
  assert.equal(formatChinaDateTime(null), '--');
  assert.equal(formatDuration(450), '450ms');
  assert.equal(formatDuration(2_340), '2.3s');
  assert.equal(formatDuration(null), '--');
  assert.equal(formatUsd(1234.5, true), '+1,234.50');
  assert.equal(formatUsd(null), '待同步');
  assert.equal(formatPct(-1.25), '-1.25%');

  // Route & workspace navigation
  const route = parseRoute('#/daily-report');
  assert.deepEqual(route, { page: 'daily-report' });
  assert.equal(entryOf(route), 'daily-report');
  assert.equal(navEntries['daily-report'].workspace, 'overview');
  assert.deepEqual(breadcrumbOf(route), { workspace: '总览与资产', page: 'AI 每日汇报' });

  // Concise v2 vs legacy v1 presentation helpers
  const sampleSections = [
    { module: 'OK1', status: 'healthy' as const, summary: '平稳', keyMetrics: [] },
    { module: 'WARN1', status: 'warning' as const, summary: '告警', keyMetrics: [] },
  ];
  const legacyPart = partitionDailyStrategySections(sampleSections, undefined);
  assert.deepEqual(legacyPart.primary.map(s => s.module), ['WARN1']);
  assert.deepEqual(legacyPart.foldedHealthy.map(s => s.module), ['OK1']);

  const v2Part = partitionDailyStrategySections(sampleSections, 2);
  assert.deepEqual(v2Part.primary.map(s => s.module), ['WARN1', 'OK1']);
  assert.deepEqual(v2Part.foldedHealthy, []);

  assert.equal(hasDailyMarketContent({ summary: '  ', opportunities: [''], newsHighlights: [] }), false);
  assert.equal(hasDailyMarketContent({ summary: '', opportunities: ['Apyx 折价'], newsHighlights: [] }), true);
  assert.equal(dailyMarketHeading({ summary: '', opportunities: ['Apyx 折价'], newsHighlights: [] }), '交易机会');
  assert.equal(dailyMarketHeading({ summary: '', opportunities: [], newsHighlights: ['强相关快讯'] }), '强相关快讯');
  assert.equal(dailyMarketHeading({ summary: '综述', opportunities: ['A'], newsHighlights: ['B'] }), '交易机会与快讯');

  assert.equal(isDailyReportQuiet({ overallStatus: 'healthy', actionItems: [] }), true);
  assert.equal(isDailyReportQuiet({ overallStatus: 'warning', actionItems: [] }), false);
  assert.equal(isDailyReportQuiet({
    overallStatus: 'healthy',
    actionItems: [{ priority: 'low', title: '留意', detail: '说明' }],
  }), false);
});
