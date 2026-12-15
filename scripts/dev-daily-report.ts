// 「AI 每日汇报」（#/daily-report）离线本地预览：
// 不联网、不用真实密钥、仅监听 127.0.0.1；预置 1 份旧版 v1 历史归档以验证兼容折叠，并按顺序演示：
//   第 1 次生成：v2 事件日（待办置顶 + DEX 异常 + Apyx 交易机会 + 多日追踪记忆）
//   第 2 次生成：v2 静默平稳日（15 秒极简模式：今日无需操作、空区块完全省略）
//   第 3 次生成：agy 凭据过期横幅与恢复指引
// 独立飞书日报机器人测试卡片与日报推送在本地直接拦截返回成功（不外发网络请求）。
// 用法：pnpm build:web; node scripts/dev-daily-report.ts [--port 4744]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { AiRunner } from '../src/ai/agy-runner.ts';
import { dailyReportHttp } from '../src/daily-report/http.ts';
import { createDailyReportService } from '../src/daily-report/service.ts';
import { DAILY_REPORT_DATABASE, openDailyReportStore } from '../src/daily-report/store.ts';
import { createExecutor } from '../src/executor.ts';
import { runExecutor } from '../src/runtime.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4744' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const dir = mkdtempSync(join(tmpdir(), 'tp-dev-daily-report-'));
const drStore = openDailyReportStore(join(dir, DAILY_REPORT_DATABASE));
const baseNow = Date.UTC(2026, 11, 8, 4, 0, 0); // 2026-12-08 12:00 UTC+8
let tickOffset = 0;
const now = () => baseNow + (tickOffset += 1_000);

// Seed a legacy v1 archived report so browser verification covers backward compatibility & healthy-module folding.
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
    headline: '旧版 v1 存档：全平台平稳运行，净值小幅增长',
    executiveSummary: '全平台运行正常，所有策略处于监控状态。',
    netWorthSummary: '净值主要由现货与合约持仓微幅浮盈驱动。',
    yesterdayComparison: '较前日无新增风险。',
    systemHealth: { status: 'healthy', summary: 'CPU 14%，内存 41%，无异常告警。', highlights: ['依赖连线全绿'] },
    strategySections: [
      { module: '原油 / 海力士', status: 'healthy', summary: '自动规则待命中，无未结人工任务。', keyMetrics: ['待核对 0'] },
      { module: 'Bybit 期权', status: 'healthy', summary: 'Greeks 处于预算内。', keyMetrics: ['Delta +0.06'] },
    ],
    marketAndNews: { summary: '行情整体温和。', opportunities: [], newsHighlights: [] },
    actionItems: [],
    riskNotes: '常规关注市场波动。',
  },
});

let step = 0;
const fakeRunner: AiRunner = {
  provider: 'agy-headless-demo',
  bin: 'agy (offline demo)',
  async run() {
    step += 1;
    await new Promise(resolve => setTimeout(resolve, 60));
    if (step === 1) {
      return {
        ok: true,
        durationMs: 60,
        output: {
          reportDate: '2026-12-08',
          overallStatus: 'warning',
          headline: '净值 +1,850 USD，DEX 剥头皮滑点超阈需午后核查',
          executiveSummary: '今日主要变化集中在 Binance 与期权浮盈扩大，以及 DEX 剥头皮单笔 IOC 越价偏高；其余模块平稳静默。',
          netWorthSummary: '增量主要由 Binance (+1,200 USD) 与 Bybit (+650 USD) 持仓贡献，无新增出入金。',
          yesterdayComparison: '新增 DEX 剥头皮滑点预警；Apyx 折价走阔至 -0.85% 接近入场窗口。',
          systemHealth: { status: 'healthy', summary: '', highlights: [] },
          strategySections: [
            { module: 'DEX 价差', status: 'warning', summary: '剥头皮 24h 净赚 +210 USD，但出现 1 笔 IOC 越价偏高。', keyMetrics: ['今日 +210 USD', '在途 1'] },
          ],
          marketAndNews: {
            summary: '',
            opportunities: ['Apyx apxUSD/CR 折价走阔至 -0.85%，接近阶梯入场阈值', 'Var 筛选 BTC 跨所年化费差 +26.4%'],
            newsHighlights: [],
          },
          actionItems: [
            { priority: 'high', title: '核查 DEX 剥头皮滑点上限', detail: '前往 DEX 价差 → 剥头皮页核对近 24h 滑点分布，决定是否收紧最大滑点。', issueKey: 'act:dex-slippage' },
          ],
          riskNotes: '',
        },
      };
    }
    if (step === 2) {
      return {
        ok: true,
        durationMs: 45,
        output: {
          reportDate: '2026-12-08',
          overallStatus: 'healthy',
          headline: '全线平稳，净值稳步上行，今日无需操作',
          executiveSummary: '',
          netWorthSummary: '盈利主要由 Binance 与 Bybit 持仓浮盈贡献，口径完整。',
          yesterdayComparison: '前次 DEX 滑点预警已核销，其余指标无显著波动。',
          systemHealth: { status: 'healthy', summary: '', highlights: [] },
          strategySections: [],
          marketAndNews: { summary: '', opportunities: [], newsHighlights: [] },
          actionItems: [],
          riskNotes: '',
        },
      };
    }
    return { ok: false, kind: 'auth_expired', message: 'agy 凭据已过期或未登录（离线演示）', durationMs: 30 };
  },
};

const service = createDailyReportService({
  store: drStore,
  dir,
  runner: fakeRunner,
  now,
  manualCooldownMs: 0,
  warmupMs: 0,
  fetchImpl: async () => new Response(JSON.stringify({ code: 0 }), { status: 200 }),
  collectors: {
    asset: {
      state: async () => ({ imported: true, importedAt: '2026-12-08T03:00:00Z', snapshots: { count: 30, first: '2026-11-08', last: '2026-12-08', archived: 0 } }),
      ledger: async () => ({
        imported: true,
        summary: {
          valuation: { total: 103_450, missingValues: 0, partial: false },
          measures: { held: 103_450, withdrawn: 25_000, adjusted: 128_450, recorded: 5_000 },
        },
      }),
      dailyChanges: async () => ({
        imported: true,
        today: '2026-12-08',
        windowStart: '2026-09-10',
        days: [
          {
            date: '2026-12-08',
            previousDate: '2026-12-07',
            gapDays: 1,
            previousAdjusted: 126_600,
            adjusted: 128_450,
            change: 1_850,
            heldChange: 1_850,
            withdrawnChange: 0,
            partial: false,
            sources: [
              { id: 'binance', project: 'Binance', kind: '交易所', previous: 62_000, current: 63_200, change: 1_200, details: [] },
              { id: 'bybit', project: 'Bybit', kind: '交易所', previous: 31_000, current: 31_650, change: 650, details: [] },
            ],
            attribution: {
              cashFlows: { knownNetUsd: 0 },
              knownPositionChange: 1_620,
              unexplained: 230,
              note: '口径说明',
            },
          },
        ],
      }),
    },
    system: {
      host: async () => ({
        cpu: { usagePercent: 16.4, loadAverage: [0.35] },
        memory: { usedPercent: 42.0 },
        disks: [{ id: 'data', usedPercent: 28.5 }],
        process: { rssBytes: 112 * 1024 * 1024, loopDelayMs: { p99: 9.8 } },
        connections: [{ id: 'market', state: 'ok' }],
      }),
      status: () => ({
        health: { walBytes: 1_500_000, loops: [] },
        dependencies: { incidents: [] },
        feishu: { pending: 0, failed: 0, lastError: null },
      }),
      problemLogs: () => ({ items: [{ at: baseNow - 600_000, text: 'DEX 价差：单笔 IOC 越价偏高' }] }),
    },
    options: () => ({ bybit: { positionCount: 2 }, deribitIv: { btc: { current: { dvol: 42.1 } } } }),
    dex: async () => ({ live: { enabled: true, positionCount: 1 }, scalp: { enabled: true, positionCount: 1 } }),
    news: async () => ({ items: [{ time: baseNow - 300_000, source: 'EQN', zh: '美股期指盘前小幅走高' }] }),
  },
});

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit] });
if (!executor.acquire()) throw new Error('写入租约被占用');
const app = loadWebApp();

const running = runExecutor({
  executor,
  store,
  dir,
  port,
  app,
  ...demoHttp(executor, { modules: [dailyReportHttp(service)], flags: { asset: true } }),
  listen: { address: '127.0.0.1', urlHost: '127.0.0.1' },
  passes: [],
  startedMessage: `AI 每日汇报离线预览已启动（127.0.0.1:${port}），数据目录 ${dir}`,
  onStopped: async () => {
    await service.close();
    executor.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  },
});

let loginUrl = '';
for (let i = 0; i < 100 && !loginUrl; i += 1) {
  try { loginUrl = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(`DEV_DAILY_REPORT_READY ${loginUrl}#/daily-report\n`);

const stop = () => { void running.shutdown('signal'); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
await running.done;
