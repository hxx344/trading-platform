// 「AI 每日汇报」（#/daily-report）真实无头 Chrome 浏览器验收（1280×800 与 390×844，严格 CSP）。
// 覆盖：旧版 v1 历史归档正常模块自动折叠、v2 事件日（待办置顶 + 系统异常 + 重点策略 + 交易机会 + 多日追踪记忆）、
// v2 静默平稳日（空区块省略 + 今日无需操作）、agy 凭据过期横幅、历史归档切换、零横向溢出与零内联样式。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { dailyReportHttp } from '../../src/daily-report/http.ts';
import { createDailyReportService } from '../../src/daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../../src/daily-report/store.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close().catch(() => {}); });

async function assertCleanLayout(page, label) {
  const m = await page.evaluate(() => {
    const root = document.querySelector('[data-daily-report]');
    const styled = root ? root.querySelectorAll('[style]').length : -1;
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    return { hasRoot: Boolean(root), styled, overflow };
  });
  assert.equal(m.hasRoot, true, `${label}: 缺少 [data-daily-report] 容器`);
  assert.equal(m.styled, 0, `${label}: 不允许出现内联 style=`);
  assert.equal(m.overflow, 0, `${label}: 横向溢出 ${m.overflow}px`);
}

function createFixtureDailyReport(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-browser-dr-'));
  const drStore = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));
  const baseNow = Date.UTC(2026, 11, 8, 4, 0, 0);
  let tick = 0;
  const now = () => baseNow + (tick += 1_000);

  // Seed legacy v1 archive with healthy modules & healthy system to verify backward-compatible folding.
  drStore.saveReport({
    id: 'legacy-v1-report',
    runId: 'run-legacy-v1',
    reportDate: '2026-12-07',
    createdAt: baseNow - 86_400_000,
    trigger: 'scheduled',
    provider: 'agy-headless-demo',
    model: null,
    effort: null,
    deliveryStatus: 'sent',
    deliveredAt: baseNow - 86_400_000 + 2_000,
    deliveryError: null,
    deliveryAttempts: 1,
    facts: {
      collectedAt: baseNow - 86_400_000,
      reportDate: '2026-12-07',
      netWorth: {
        status: 'ok',
        error: null,
        todayDate: '2026-12-07',
        snapshotDate: '2026-12-07',
        previousDate: '2026-12-06',
        gapDays: 1,
        noSnapshot: false,
        staleSnapshot: false,
        partial: false,
        heldUsd: 101_600,
        withdrawnUsd: 25_000,
        adjustedUsd: 126_600,
        liveHeldUsd: 101_600,
        liveWithdrawnUsd: 25_000,
        liveAdjustedUsd: 126_600,
        previousAdjustedUsd: 126_100,
        dailyChangeUsd: 500,
        dailyChangePct: 0.4,
        heldChangeUsd: 500,
        withdrawnChangeUsd: 0,
        knownCashFlowUsd: 0,
        knownPositionChangeUsd: 480,
        unexplainedUsd: 20,
        topSources: [],
        recentTrend: [],
      },
      moduleCounts: { enabled: 6, ok: 6, degraded: 0, unavailable: 0 },
      problemLogCount24h: 0,
      dependencyIncidentsOpen: 0,
      sources: [
        { id: 'asset', label: '资产账本与净值日变动', status: 'ok', note: '快照日 2026-12-07' },
        { id: 'dex', label: 'DEX 价差', status: 'ok', note: null },
      ],
    },
    output: {
      reportDate: '2026-12-07',
      overallStatus: 'healthy',
      headline: '旧版 v1 存档：全平台平稳运行',
      executiveSummary: '所有策略平稳运行。',
      netWorthSummary: '持仓微幅浮盈。',
      yesterdayComparison: '较前日无新增风险。',
      systemHealth: { status: 'healthy', summary: 'CPU 14%，内存 41%。', highlights: ['依赖连线全绿'] },
      strategySections: [
        { module: '原油 / 海力士', status: 'healthy', summary: '规则待命中。', keyMetrics: ['待核对 0'] },
        { module: 'Bybit 期权', status: 'healthy', summary: 'Greeks 正常。', keyMetrics: ['Delta +0.06'] },
      ],
      marketAndNews: { summary: '行情温和。', opportunities: [], newsHighlights: [] },
      actionItems: [],
      riskNotes: '常规留意波动。',
    },
  });

  let step = 0;
  const service = createDailyReportService({
    store: drStore,
    dir,
    now,
    warmupMs: 0,
    manualCooldownMs: 0,
    log: () => {},
    fetchImpl: async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }),
    runner: {
      provider: 'agy-browser-stub',
      bin: 'agy-browser-stub',
      async run() {
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            durationMs: 25,
            output: {
              reportDate: '2026-12-08',
              overallStatus: 'warning',
              headline: '总净值 +1,850 USD，DEX 价差出现 1 笔待处理单腿',
              executiveSummary: '核心变化为 DEX 价差出现单腿敞口，其余策略平稳无变动。',
              netWorthSummary: '已知持仓浮盈贡献 +1,620 USD，未登记资金流为 0。',
              yesterdayComparison: '较昨日新增 DEX 单腿异常；其余旧项无变化。',
              systemHealth: { status: 'warning', summary: 'DEX 同步延迟偏高，需留意连接质量。', highlights: ['延迟 p95 偏高'] },
              strategySections: [
                { module: 'DEX 价差', status: 'warning', summary: 'NVDA 存在 1 笔单腿仓位待人工确认。', keyMetrics: ['单腿 1', '24h +180 USD'] },
              ],
              marketAndNews: { summary: '', opportunities: ['Apyx apxUSD 折价扩大至 -0.78%，进入折价关注区'], newsHighlights: [] },
              actionItems: [
                { priority: 'high', title: '核查 DEX 价差单腿仓位', detail: '前往 DEX 价差页确认平补或手工了结。', issueKey: 'dex:single_leg' },
              ],
              riskNotes: '',
            },
          };
        }
        if (step === 2) {
          return {
            ok: true,
            durationMs: 20,
            output: {
              reportDate: '2026-12-08',
              overallStatus: 'healthy',
              headline: '总净值微增 +120 USD，全平台无新增异常与待办',
              executiveSummary: '',
              netWorthSummary: '',
              yesterdayComparison: '',
              systemHealth: { status: 'healthy', summary: '', highlights: [] },
              strategySections: [],
              marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
              actionItems: [],
              riskNotes: '',
            },
          };
        }
        return {
          ok: false,
          kind: 'auth_expired',
          message: '无头 agy 登录凭据已失效，请重新登录。',
          durationMs: 15,
        };
      },
    },
    collectors: {
      asset: {
        state: async () => ({ imported: true, snapshots: { count: 14, first: '2026-11-25', last: '2026-12-08', archived: 0 } }),
        ledger: async () => ({
          imported: true,
          summary: {
            valuation: { total: 103_450, missingValues: 0, partial: false },
            measures: { held: 103_450, withdrawn: 25_000, adjusted: 128_450, recorded: 0 },
          },
        }),
        dailyChanges: async () => ({
          imported: true,
          today: '2026-12-08',
          days: [{
            date: '2026-12-08',
            previousDate: '2026-12-07',
            gapDays: 1,
            previousAdjusted: 126_600,
            adjusted: 128_450,
            change: 1_850,
            heldChange: 1_850,
            withdrawnChange: 0,
            partial: false,
            sources: [],
            attribution: { cashFlows: { rows: [], knownNetUsd: null }, knownPositionChange: 1_620, unexplained: 230 },
          }],
        }),
      },
      dex: async () => (step === 0
        ? { live: { on: true, todayNetUsd: 180, positions: [{ id: 'p1', symbol: 'NVDA', singleLeg: true }] } }
        : { live: { on: true, positions: [] } }),
      crossEx: () => (step === 0
        ? { configured: true, status: 'review', residualShares: 1.5, inBatch: false, pendingConflict: false, ledgerBlocked: false, job: { status: 'review', message: '本地残腿 1.5 股待核对', failedOrders: 0, partialOrders: 0 } }
        : { configured: true, status: 'idle', residualShares: 0, inBatch: false, pendingConflict: false, ledgerBlocked: false, job: null }),
      exdivArb: () => (step === 0
        ? { degradedReason: null, activePositionCount: 1, attentionCount: 0, realizedPnlUsd: 120, estimatedPnlUsd: 45, lastRefreshError: null, abnormalJobCount: 0 }
        : { degradedReason: null, activePositionCount: 0, attentionCount: 0, realizedPnlUsd: null, estimatedPnlUsd: null, lastRefreshError: null, abnormalJobCount: 0 }),
      crowdsec: async () => ({ state: 'ok', firewallRunning: true, activeBans: 18, sshAlerts24h: 3, droppedPackets: 240 }),
    },
  });

  t.after(async () => {
    await service.close();
    drStore.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return service;
}

for (const size of [viewport, mobile]) {
  test(`AI 每日汇报：旧版 v1 折叠、v2 事件日、v2 静默平稳日与凭据过期（${size.width}×${size.height}）`, async t => {
    const service = createFixtureDailyReport(t);
    const statusViews = homeViews('nonempty');
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([dailyReportHttp(service)]),
      shell: () => ({ modules: { asset: true }, monitor: null }),
      views: {
        status: statusViews.status,
        dependencyHistory: statusViews.dependencyHistory,
      },
    }));
    const page = await openPage(t, browser, site, size);
    const consoleErrors = [];
    const failedUrls = [];
    await page.route(/\/(api\/(?:update|host|read-token)|favicon\.ico)$/, route => route.fulfill({ status: 204, body: '' }));
    page.on('console', msg => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', res => {
      if (res.status() >= 400) failedUrls.push(`${res.status()} ${new URL(res.url()).pathname}`);
    });

    await page.goto(`${site.origin}/#/daily-report`);
    const root = page.locator('[data-daily-report]');
    const headline = root.locator('.dr-headline-head h3');
    await headline.filter({ hasText: '旧版 v1 存档：全平台平稳运行' }).waitFor();

    // 1) Legacy v1 archive folds healthy system & 2 healthy strategy sections by default
    const foldedSummary = root.getByText('已折叠的正常模块与系统状态（3 项）');
    await foldedSummary.waitFor();
    assert.equal(await root.getByText('原油 / 海力士').isVisible(), false);
    await foldedSummary.click();
    await root.getByText('原油 / 海力士').waitFor({ state: 'visible' });
    await root.getByText('Bybit 期权').waitFor({ state: 'visible' });
    await assertCleanLayout(page, `legacy-v1-${size.width}`);

    await root.getByText(/生成后归档.*开启飞书推送时手动生成也会发送/).waitFor();
    // 2) Run #1 -> v2 event day (actions first, execution review, abnormal system, notable strategy, pnl attribution, strategy overview, opportunities-only heading, tracked memory)
    await root.getByRole('button', { name: '立即生成' }).click();
    await headline.filter({ hasText: '总净值 +1,850 USD，DEX 价差出现 1 笔待处理单腿' }).waitFor();
    await root.getByText('待处理 1 项').waitFor();
    await root.getByText('今日待办（1）').waitFor();
    await root.getByText('核查 DEX 价差单腿仓位').waitFor();
    await root.locator('[data-dr-execution-review]').getByText('CrossEx KORU').waitFor();
    await root.locator('[data-dr-pnl-attribution]').getByText('除息套利').waitFor();
    await root.locator('[data-dr-strategy-overview]').getByText('CrowdSec 拦截统计').waitFor();
    await root.getByText('系统异常与告警').waitFor();
    await root.getByText('重点策略变动').waitFor();
    await root.getByRole('heading', { name: '交易机会', exact: true }).waitFor();
    assert.equal(await root.locator('.dr-risk-note').count(), 0);
    assert.equal(await root.getByText(/已折叠的正常模块与系统状态/).count(), 0);

    // Open archive & memory details and check structured baseline + tracked items
    await root.getByText('历史日报归档、昨日记忆与运行日志').click();
    await root.getByText('结构化指标基线：2026-12-08').waitFor();
    await root.getByText(/首次 12-08 · 持续 1 天/).first().waitFor();
    await assertCleanLayout(page, `v2-event-${size.width}`);

    // 3) Run #2 -> v2 quiet day (empty blocks omitted cleanly, single quiet pill + subtle bar)
    await root.getByRole('button', { name: '立即生成' }).click();
    await headline.filter({ hasText: '总净值微增 +120 USD，全平台无新增异常与待办' }).waitFor();
    await root.locator('.dr-headline-head').getByText('✓ 今日无需操作').waitFor();
    await root.locator('.dr-quiet-bar').getByText(/全平台平稳运行/).waitFor();
    assert.equal(await root.getByText('盈亏归因与口径').count(), 0);
    assert.equal(await root.getByText('较昨日变化（Delta）').count(), 0);
    assert.equal(await root.getByText('系统异常与告警').count(), 0);
    assert.equal(await root.getByText('重点策略变动').count(), 0);
    assert.equal(await root.getByRole('heading', { name: '交易机会' }).count(), 0);
    assert.equal(await root.locator('.dr-risk-note').count(), 0);
    await assertCleanLayout(page, `v2-quiet-${size.width}`);

    // 4) Switch back to legacy v1 archived report from history table
    const legacyRow = root.locator('tr', { hasText: '2026-12-07' });
    await legacyRow.getByRole('button', { name: '查看' }).click();
    await headline.filter({ hasText: '旧版 v1 存档：全平台平稳运行' }).waitFor();
    await root.getByRole('button', { name: '回到最新' }).click();
    await headline.filter({ hasText: '总净值微增 +120 USD，全平台无新增异常与待办' }).waitFor();

    // 5) Run #3 -> auth_expired banner
    await root.getByRole('button', { name: '立即生成' }).click();
    await root.getByText('agy 凭据已过期或未登录（定时汇报已自动暂停）').waitFor();
    await assertCleanLayout(page, `auth-expired-${size.width}`);

    assert.deepEqual(consoleErrors, [], `出现浏览器控制台报错: ${consoleErrors.join('; ')} | failed=${failedUrls.join(', ')}`);
  });
}
