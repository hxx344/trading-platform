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
