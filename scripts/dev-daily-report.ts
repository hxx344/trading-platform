// 「AI 每日汇报」（#/daily-report）离线本地预览：
// 不联网、不用真实密钥、仅监听 127.0.0.1；按顺序演示：
//   第 1 次生成：总净值稳步增长 + 1 条 DEX 滑点预警（带昨日对比、行动建议与完整模块覆盖）
//   第 2 次生成：agy 凭据过期横幅与恢复指引
//   第 3 次生成：全平台运行正常并恢复凭据状态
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
          headline: '总净值较前日增长 +1,850.00 USD，DEX 价差出现 1 笔待核查滑点预警',
          executiveSummary: '今日资产账本调整后总净值 128,450.00 USD（+1.46%），主要由 Binance 与期权持仓盈利贡献。系统负载、主库与大部分策略模块平稳；DEX 价差模块有 1 笔剥头皮订单滑点超出常规阈值，建议午后核对。',
          netWorthSummary: '快照日 2026-12-08（估值完整）：持有 103,450.00 USD、累计出金 25,000.00 USD；已知持仓贡献 +1,620.00 USD、已标注净资金流 0.00 USD、未解释差额 +230.00 USD（含估值时点差，不视为交易收益）。',
          yesterdayComparison: '较昨日新增 1 条 DEX 价差滑点预警，其余昨日关注的油气价差偏差已回落至正常区间。',
          systemHealth: {
            status: 'healthy',
            summary: 'CPU 16.4%、内存 42.0%、事件循环 p99 9.8ms，无未恢复依赖告警。',
            highlights: ['近 24h 问题日志共 4 条（已聚类去重）', '飞书主发件箱无积压'],
          },
          strategySections: [
            { module: 'DEX 价差', status: 'warning', summary: '剥头皮主策略 24h 净赚 +210 USD，但有 1 笔 IOC 越价偏高触发提醒。', keyMetrics: ['在途仓位 1', '近 24h 成交 14 笔'] },
            { module: 'ASTER 配对与拆单', status: 'healthy', summary: '2 个启用配对保证金均衡，无 ADL 与受阻划转。', keyMetrics: ['配对 2', 'ADL 0'] },
            { module: 'Bybit 期权与 IV', status: 'healthy', summary: '当前持有 1 组跨期看涨对角，Greeks 在预算内，Deribit DVOL 位于 42% 中性分位。', keyMetrics: ['Delta +0.08', 'DVOL 42.1%'] },
            { module: '原油 / 海力士 / 原生跨所', status: 'healthy', summary: '无未结束或待人工核对任务，自动规则正常待命。', keyMetrics: ['待核对 0'] },
          ],
          marketAndNews: {
            summary: '永续合约跨所资金费率温和分化，宏观面今日无高影响冲击事件。',
            opportunities: ['Var 筛选：BTC/ETH 跨所年化费差最高 +19.4%，最快回本 14.2 小时', '海力士 ADR 溢价回落至 +1.35%'],
            newsHighlights: ['EQN：美股期指盘前小幅走高，加密现货 ETF 净流入延续'],
          },
          actionItems: [
            { priority: 'high', title: '核查 DEX 价差剥头皮滑点记录', detail: '前往 DEX 价差 → 剥头皮页查看近 24h 遥测直方图，确认是否需收紧最大滑点上限。' },
            { priority: 'low', title: '确认独立日报机器人每日 12:00 UTC+8 定时开关', detail: '验证测试卡片送达后，可在下方打开自动定时推送。' },
          ],
          riskNotes: '本页顶部总净值与日变动直接取自服务端资产账本；未解释差额不代表交易收益。',
        },
      };
    }
    if (step === 2) {
      return { ok: false, kind: 'auth_expired', message: 'agy 凭据已过期或未登录（离线演示）', durationMs: 30 };
    }
    return {
      ok: true,
      durationMs: 45,
      output: {
        reportDate: '2026-12-08',
        overallStatus: 'healthy',
        headline: '凭据已恢复，全平台各项指标与净值变动均运行正常',
        executiveSummary: '所有已启用策略与依赖服务恢复全绿状态，资产总净值保持在 128,450.00 USD。',
        netWorthSummary: '与上一份同日快照一致，无新增异常变动。',
        yesterdayComparison: '已核销前一份日报中的 DEX 滑点预警，当前无未结高优风险。',
        systemHealth: { status: 'healthy', summary: '主机与全部子进程健康在线。', highlights: ['CPU 14.2%', '未恢复依赖告警 0'] },
        strategySections: [
          { module: '全平台策略模块', status: 'healthy', summary: 'ASTER、原油/海力士、期权、DEX 价差、Apyx 均运行正常。', keyMetrics: ['正常 9/9'] },
        ],
        marketAndNews: { summary: '行情平稳，无新增高优先级异动。', opportunities: ['BTC 永续资金费率平稳'], newsHighlights: [] },
        actionItems: [],
        riskNotes: '常规关注保证金占用与盘口深度。',
      },
    };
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
    aster: () => ({ pairs: [{ id: 'pair-a', enabled: true, blocked: null }] }),
    options: () => ({ bybit: { positionCount: 2 }, deribitIv: { btc: { current: { dvol: 42.1 } } } }),
    dex: async () => ({ live: { enabled: true, positionCount: 1 }, scalp: { enabled: true, positionCount: 1 } }),
    news: async () => ({ items: [{ time: baseNow - 300_000, source: 'EQN', zh: '美股期指盘前小幅走高' }] }),
  },
});

const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const executor = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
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
