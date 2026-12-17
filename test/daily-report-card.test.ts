import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_DAILY_CARD_BYTES, dailyReportCard, dailyReportTestCard } from '../src/daily-report/card.ts';
import type { DailyReportRecord } from '../src/daily-report/schema.ts';

function sampleRecord(extraStrategies = 0): DailyReportRecord {
  const strategies = [
    { module: 'ASTER 配对', status: 'healthy' as const, summary: '配对运行平稳', keyMetrics: ['已启用 2', '无 ADL'] },
    { module: 'DEX 价差', status: 'warning' as const, summary: '部分标的滑点偏高，需关注回撤', keyMetrics: ['24h -320 USD', '卡单 1'] },
    ...Array.from({ length: extraStrategies }, (_, i) => ({
      module: `扩展策略模块 ${i + 1}`,
      status: 'healthy' as const,
      summary: '运行正常，详细指标较多用于测试飞书卡片 20KB 预算裁剪。'.repeat(6),
      keyMetrics: ['指标A 123.45', '指标B 678.90', '指标C +1.2%'],
    })),
  ];
  return {
    id: 'rep1234567890abc',
    runId: 'run1234567890abc',
    reportDate: '2026-12-08',
    createdAt: Date.UTC(2026, 11, 8, 4, 0, 0),
    trigger: 'scheduled',
    provider: 'agy-headless',
    model: null,
    effort: null,
    deliveryStatus: 'pending',
    deliveredAt: null,
    deliveryError: null,
    deliveryAttempts: 0,
    facts: {
      collectedAt: Date.UTC(2026, 11, 8, 4, 0, 0),
      reportDate: '2026-12-08',
      netWorth: {
        status: 'ok',
        error: null,
        todayDate: '2026-12-08',
        snapshotDate: '2026-12-08',
        previousDate: '2026-12-07',
        gapDays: 1,
        noSnapshot: false,
        staleSnapshot: false,
        partial: false,
        heldUsd: 100_000,
        withdrawnUsd: 25_000,
        adjustedUsd: 125_000,
        liveHeldUsd: 100_000,
        liveWithdrawnUsd: 25_000,
        liveAdjustedUsd: 125_000,
        previousAdjustedUsd: 123_500,
        dailyChangeUsd: 1_500,
        dailyChangePct: 1.21,
        heldChangeUsd: 1_500,
        withdrawnChangeUsd: 0,
        knownCashFlowUsd: 0,
        knownPositionChangeUsd: 1_300,
        unexplainedUsd: 200,
        topSources: [],
        recentTrend: [],
      },
      moduleCounts: { enabled: 8, ok: 7, degraded: 1, unavailable: 0 },
      problemLogCount24h: 3,
      dependencyIncidentsOpen: 0,
      sources: [],
    },
    output: {
      reportDate: '2026-12-08',
      overallStatus: 'warning',
      headline: '总净值稳步上行，但 DEX 价差出现 1 笔待处理异常',
      executiveSummary: '调整后总净值较前日增加 1,500 USD，整体系统运行稳定，唯独 DEX 价差存在滑点异常需核查。',
      netWorthSummary: '净值主要由已知持仓盈利驱动，无新增出入金。',
      yesterdayComparison: '较昨日新增 1 条 DEX 滑点预警，其余旧风险已消除。',
      systemHealth: { status: 'healthy', summary: '主机与依赖连线正常', highlights: ['CPU 18%', '内存 45%'] },
      strategySections: strategies,
      marketAndNews: { summary: '永续资金费率温和走高', opportunities: ['BTC 跨所年化 +18%'], newsHighlights: ['宏观数据平稳'] },
      actionItems: [{ priority: 'high', title: '核查 DEX 价差异常仓位', detail: '打开 DEX 价差页确认是否存在卡单。' }],
      riskNotes: '市场波动放大时注意保证金占用。',
    },
  };
}

test('飞书卡片 2.0：精确绑定服务端净值 KPI、异常优先排序且严格遵守 17.4KB 字节预算', () => {
  const card = dailyReportCard(sampleRecord(0));
  assert.equal(card.schema, '2.0');
  const text = JSON.stringify(card);
  assert.ok(text.includes('125,000.00'));
  assert.ok(text.includes('+1,500.00 (+1.21%)'));
  // Warning strategy appears before healthy strategy
  assert.ok(text.indexOf('DEX 价差') < text.indexOf('ASTER 配对'));

  // Oversized report trims cleanly under MAX_DAILY_CARD_BYTES
  const bigCard = dailyReportCard(sampleRecord(25));
  const bigText = JSON.stringify(bigCard);
  assert.ok(Buffer.byteLength(bigText, 'utf8') <= MAX_DAILY_CARD_BYTES);
  assert.ok(bigText.includes('已折叠'));
  assert.ok(bigText.includes('125,000.00'));

  // Boundary sweep around 17,400 bytes: fold notice bytes are reserved inside loop, never exceeding limit
  for (const count of [8, 12, 16, 20, 25, 40]) {
    const sizedCard = dailyReportCard(sampleRecord(count));
    const sizedBytes = Buffer.byteLength(JSON.stringify(sizedCard), 'utf8');
    assert.ok(sizedBytes <= MAX_DAILY_CARD_BYTES, `count=${count} exceeded budget: ${sizedBytes}`);
  }

  // Test card
  const testCard = dailyReportTestCard(Date.UTC(2026, 11, 8, 4, 0, 0));
  assert.equal(testCard.schema, '2.0');
  assert.ok(JSON.stringify(testCard).includes('独立机器人测试成功'));
});

test('飞书卡片 2.0：覆盖无日快照、过期快照与实时差异、缺失估值及资产账本禁用/未导入/不可用分支', () => {
  const noSnap = sampleRecord(0);
  noSnap.facts.netWorth.noSnapshot = true;
  noSnap.facts.netWorth.snapshotDate = null;
  noSnap.facts.netWorth.previousDate = null;
  noSnap.facts.netWorth.dailyChangeUsd = null;
  noSnap.facts.netWorth.dailyChangePct = null;
  assert.ok(JSON.stringify(dailyReportCard(noSnap)).includes('尚无历史日快照'));

  const staleAndLive = sampleRecord(0);
  staleAndLive.facts.netWorth.staleSnapshot = true;
  staleAndLive.facts.netWorth.snapshotDate = '2026-12-07';
  staleAndLive.facts.netWorth.partial = true;
  staleAndLive.facts.netWorth.liveAdjustedUsd = 127_500;
  const staleJson = JSON.stringify(dailyReportCard(staleAndLive));
  assert.ok(staleJson.includes('2026-12-07'));
  assert.ok(staleJson.includes('127,500.00'));
  assert.ok(staleJson.includes('含缺失估值项'));

  for (const [status, expected] of [
    ['disabled', '资产账本未配置'],
    ['not_imported', '资产账本尚未导入'],
    ['unavailable', '账本读取异常'],
  ] as const) {
    const rec = sampleRecord(0);
    rec.facts.netWorth.status = status;
    rec.facts.netWorth.error = status === 'unavailable' ? '账本读取异常' : null;
    assert.ok(JSON.stringify(dailyReportCard(rec)).includes(expected), status);
  }
});

test('飞书卡片 2.0 v2 极简增量模式：平静日留空省略常规噪音、事件日待办前置且仅使用安全原语', () => {
  // 1) Quiet day (v2): silent fields omitted, healthy system omitted, green-50 banner + ✓ 今日无需操作
  const quiet = sampleRecord(0);
  quiet.output = {
    reportDate: '2026-12-08',
    formatVersion: 2,
    overallStatus: 'healthy',
    headline: '总净值微增 +150 USD，无新增异常与待办',
    executiveSummary: '',
    netWorthSummary: '',
    yesterdayComparison: '',
    systemHealth: { status: 'healthy', summary: '', highlights: [] },
    strategySections: [],
    marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
    actionItems: [],
    riskNotes: '',
  };
  const quietCard = dailyReportCard(quiet);
  const quietText = JSON.stringify(quietCard);
  assert.ok(quietText.includes('今日无需操作'));
  assert.ok(quietText.includes('✓ 今日无需操作'));
  assert.ok(quietText.includes('"background_style":"green-50"'));
  assert.equal(quietText.includes('系统异常'), false);
  assert.equal(quietText.includes('系统健康'), false);
  assert.equal(quietText.includes('交易机会'), false);
  assert.equal(quietText.includes('风险提示'), false);
  assert.equal(quietText.includes('策略变动速览'), false);

  // 2) Event day (v2): action items first, abnormal system rendered, opportunities-only heading
  const eventRec = sampleRecord(0);
  eventRec.output = {
    reportDate: '2026-12-08',
    formatVersion: 2,
    overallStatus: 'warning',
    headline: '总净值 +1,500 USD，DEX 价差存在 1 笔待处理单腿',
    executiveSummary: '今日主要变化为 DEX 价差出现单腿敞口，其余策略平稳。',
    netWorthSummary: '持仓浮盈驱动 +1,300 USD，无出入金。',
    yesterdayComparison: '较昨日新增 DEX 单腿异常；原油待核对旧项已消除。',
    systemHealth: { status: 'warning', summary: '依赖连线存在 1 项未恢复告警', highlights: ['DEX 同步延迟偏高'] },
    strategySections: [
      { module: 'DEX 价差', status: 'warning', summary: '存在 1 笔单腿敞口待确认', keyMetrics: ['24h -320 USD', '单腿 1'] },
      { module: '期权与 IV', status: 'healthy', summary: 'BTC DVOL 跳升 5 pts 至 365D 高位', keyMetrics: ['BTC DVOL 58%'] },
    ],
    marketAndNews: { summary: '', opportunities: ['Apyx apxUSD 折价扩大至 -0.75%'], newsHighlights: [] },
    actionItems: [{ priority: 'high', title: '处理 DEX 单腿敞口', detail: '前往 DEX 价差页平补或确认。', issueKey: 'dex:single_leg' }],
    riskNotes: '',
  };
  const eventCard = dailyReportCard(eventRec);
  const eventText = JSON.stringify(eventCard);
  assert.ok(eventText.includes('需处理 1 项'));
  assert.ok(eventText.includes('今日待办（1）'));
  assert.ok(eventText.includes('系统异常 · 预警'));
  assert.ok(eventText.includes('策略变动速览'));
  assert.ok(eventText.includes('交易机会'));
  assert.equal(eventText.includes('交易机会与快讯'), false);
  assert.equal(eventText.includes('风险提示：'), false);
  // Action items appear before abnormal system & strategy sections
  assert.ok(eventText.indexOf('今日待办（1）') < eventText.indexOf('系统异常 · 预警'));
  assert.ok(eventText.indexOf('系统异常 · 预警') < eventText.indexOf('DEX 价差 · 预警'));

  // 3) Safety invariant: strictly no markdown / collapsible_panel / table tags
  for (const serialized of [quietText, eventText]) {
    assert.equal(serialized.includes('"tag":"markdown"'), false);
    assert.equal(serialized.includes('"tag":"collapsible_panel"'), false);
    assert.equal(serialized.includes('"tag":"table"'), false);
  }
});

test('飞书卡片 2.0：展示异常成交/残腿复盘与分策略盈亏参考，遵守 17.4KB 预算且静默日免打扰、向后兼容 v1/v2 旧存档', () => {
  const rec = sampleRecord(15);
  rec.facts.executionReview = [
    { module: 'crossEx', label: 'CrossEx KORU', kind: 'residual_leg', severity: 'high', count: 1, summary: '本地残腿 1.5 股待核对' },
    { module: 'cexWick', label: 'CEX 接针', kind: 'slippage', severity: 'medium', count: 3, summary: '近 24h 平均滑点 22.5 bps' },
  ];
  rec.facts.pnlAttribution = [
    { module: 'exdivArb', label: '除息套利', window: '已实现+估算浮盈', realizedUsd: 120, unrealizedUsd: 45, fundingUsd: null, netUsd: 165 },
    { module: 'capYt', label: 'Cap YT-stcUSD', window: '到期估算', realizedUsd: null, unrealizedUsd: -40, fundingUsd: null, netUsd: 750, note: '估算 ROI 12.5%' },
  ];
  const card = dailyReportCard(rec);
  const text = JSON.stringify(card);
  assert.ok(Buffer.byteLength(text, 'utf8') <= MAX_DAILY_CARD_BYTES);
  assert.ok(text.includes('异常成交与残腿复盘'));
  assert.ok(text.includes('CrossEx KORU'));
  assert.ok(text.includes('分策略盈亏参考'));
  assert.ok(text.includes('除息套利'));
  assert.equal(text.includes('"tag":"markdown"'), false);
  assert.equal(text.includes('"tag":"collapsible_panel"'), false);
  assert.equal(text.includes('"tag":"table"'), false);

  // Quiet v2 day without executionReview keeps PnL block quiet too
  const quiet = sampleRecord(0);
  quiet.facts.pnlAttribution = rec.facts.pnlAttribution;
  quiet.output = {
    reportDate: '2026-12-08',
    formatVersion: 2,
    overallStatus: 'healthy',
    headline: '平静日测试',
    executiveSummary: '',
    netWorthSummary: '',
    yesterdayComparison: '',
    systemHealth: { status: 'healthy', summary: '', highlights: [] },
    strategySections: [],
    marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
    actionItems: [],
    riskNotes: '',
  };
  const quietText = JSON.stringify(dailyReportCard(quiet));
  assert.equal(quietText.includes('异常成交与残腿复盘'), false);
  assert.equal(quietText.includes('分策略盈亏参考'), false);
});
