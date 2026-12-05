// 期权模块「AI 提案」（agy -p + 跨到期日组合手动确认）的离线本地预览：
// 不联网、不用密钥、仅监听 127.0.0.1；按顺序演示：
//   第 1 次分析：跨到期日看涨对角组合（可执行、带入 PlanDialog 确认开仓）
//   第 2 次分析：同到期日牛市看涨价差（展示单一到期日 SVG 到期盈亏图，可忽略）
//   第 3 次分析：服务端风控拦截提案（无效合约，确认按钮禁用）
//   第 4 次分析：agy 凭据过期横幅与恢复指引
// 用法：pnpm build:web; node scripts/dev-options-ai.ts [--port 4743]
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { createExecutor } from '../src/executor.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { optionsHttp, optionsTradeRequests } from '../src/options/module-http.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import type { AiRunner } from '../src/options/ai-runner.ts';
import { createOptionsAiService } from '../src/options/ai-service.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../src/options/ai-store.ts';
import { runExecutor } from '../src/runtime.ts';
import { optionsViews } from '../src/service/options.ts';
import { createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { loadWebApp } from '../src/web-assets.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from '../test/options-fake.ts';
import { demoHttp } from './demo-http.ts';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '4743' },
  },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('--port 无效');

const startedAt = Date.now();
const now = () => FRIDAY + (Date.now() - startedAt);
const fake = new FakeOptions(now);
const client = createOptionsClient({
  credentials: { apiKey: 'demo-options-ai-key', apiSecret: 'demo-options-ai-secret' },
  fetchImpl: async (url, init) => fake.fetch(url, init),
});
const market = createOptionMarket(client, { now });
await market.refresh();

const dir = mkdtempSync(join(tmpdir(), 'tp-dev-options-ai-'));
const optStore = openOptionsStore(join(dir, 'options.sqlite'));
const aiStore = openOptionsAiStore(join(dir, OPTIONS_AI_DATABASE), { defaultQty: '0.1' });

const NEAR_CALL = symbolOf(102_000, 'C', '15NOV26');
const FAR_CALL = symbolOf(106_000, 'C', '22NOV26');
const SAME_BUY_CALL = symbolOf(100_000, 'C', '22NOV26');
const SAME_SELL_CALL = symbolOf(106_000, 'C', '22NOV26');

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
          action: 'open',
          title: '卖近月 102k Call + 买远月 106k Call 跨期看涨对角',
          strategyLabel: '跨期看涨对角价差',
          direction: 'bullish',
          confidence: 'high',
          marketAssessment: 'BTC 指数位于 100,000 USD，近月隐含波动率相对远月偏高，适合卖出近月高估时间价值并用远月多头保护尾部风险。',
          thesis: '利用跨到期日结构收取近月 Theta，同时保留 BTC 温和上行的正向敞口；远月买腿先成交后再挂近月卖腿。',
          takeProfitCondition: '组合净收益达到预估最大支出的 40%，或近月合约剩余价值低于 80 USD 时平仓。',
          invalidationCondition: 'BTC 跌破 93,000 USD 或近月隐含波动率大幅飙升超过 85% 时提前离场。',
          riskNotes: '跨到期日组合不绘制单一到期盈亏曲线，近月到期前需关注 Gamma 变化并决定展期或整组平仓。',
          legs: [
            { symbol: NEAR_CALL, side: 'Sell', qty: '0.1', rationale: '卖出近月 102k Call 收取时间价值' },
            { symbol: FAR_CALL, side: 'Buy', qty: '0.1', rationale: '买入远月 106k Call 覆盖上行尾部风险' },
          ],
        },
      };
    }
    if (step === 2) {
      return {
        ok: true,
        durationMs: 60,
        output: {
          action: 'open',
          title: '22NOV26 100k / 106k 牛市看涨垂直价差',
          strategyLabel: '牛市看涨价差',
          direction: 'bullish',
          confidence: 'medium',
          marketAssessment: '单一到期日结构下，100k–106k 区间风险收益比清晰且亏损完全封顶。',
          thesis: '通过买入平值 Call 并卖出虚值 Call 降低权利金成本，同时锁定最大风险。',
          takeProfitCondition: 'BTC 上涨至 105,000 USD 以上或浮盈达到最大盈利的 60% 时止盈。',
          invalidationCondition: 'BTC 跌破 95,000 USD 且距到期不足 3 天时止损。',
          riskNotes: '同到期日限定风险结构，最大亏损不超过初始净权利金支出与手续费之和。',
          legs: [
            { symbol: SAME_BUY_CALL, side: 'Buy', qty: '0.1', rationale: '买入平值看涨获取方向性上行' },
            { symbol: SAME_SELL_CALL, side: 'Sell', qty: '0.1', rationale: '卖出虚值看涨降低权利金支出' },
          ],
        },
      };
    }
    if (step === 3) {
      return {
        ok: true,
        durationMs: 60,
        output: {
          action: 'open',
          title: '演示风控拦截：模型返回不在链上的合约',
          strategyLabel: '风控拦截演示',
          direction: 'neutral',
          confidence: 'low',
          marketAssessment: '演示服务端逐条合约与限额复核拦截机制。',
          thesis: '如果模型幻觉出不存在的合约，服务端会标记为风控拦截并禁用下单按钮。',
          takeProfitCondition: '不适用',
          invalidationCondition: '不适用',
          riskNotes: '此提案会被服务端直接拦截，不能进入确认下单弹窗。',
          legs: [
            { symbol: 'BTC-29DEC29-999000-C', side: 'Buy', qty: '0.1', rationale: '不在当前 Bybit 链上的测试合约' },
          ],
        },
      };
    }
    return {
      ok: false,
      kind: 'auth_expired',
      message: 'Authentication required (code: -32000)',
      durationMs: 45,
    };
  },
};

let aiRef: ReturnType<typeof createOptionsAiService> | null = null;
const engine = createOptionsEngine({
  client,
  market,
  store: optStore,
  uid: UID,
  now,
  notify: text => process.stderr.write(`[demo-notify] ${text}\n`),
  log: line => process.stderr.write(`[demo-engine] ${line}\n`),
  onTaskAccepted: task => {
    if (task.type === 'open' && task.aiProposalId) aiRef?.markExecuted(task.aiProposalId, task.id);
    else if (task.type === 'close') aiRef?.markCloseExecuted(task.id);
  },
  sleep: () => new Promise(resolve => setTimeout(resolve, 10)),
  pollMs: 50,
  sampleMs: 100,
  settings: {
    maxRiskUsd: 2_000,
    maxMarginUsd: 5_000,
    legQty: '0.1',
    strategyMode: 'iron_condor',
    orderTimeoutMs: 60_000,
    estimates: DEFAULT_ESTIMATES,
  },
});

const ai = createOptionsAiService({
  store: aiStore,
  market,
  client,
  engine,
  estimates: DEFAULT_ESTIMATES,
  hardLimits: { maxRiskUsd: 2_000, maxMarginUsd: 5_000 },
  orderTimeoutMs: 60_000,
  dir,
  runner: fakeRunner,
  notify: text => process.stderr.write(`[demo-ai-notify] ${text}\n`),
  log: line => process.stderr.write(`[demo-ai] ${line}\n`),
  now,
  manualCooldownMs: 0,
});
aiRef = ai;

const app = loadWebApp();
const store = openStore(join(dir, 'executor.sqlite'));
const { binance, bybit, aster, asterTrading } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit], transfers: aster, adl: asterTrading, positions: asterTrading });
if (!service.acquire()) throw new Error('写入租约被占用');

const views = optionsViews(engine, ai);
const run = runExecutor({
  executor: service,
  store,
  dir,
  port,
  app,
  passes: [],
  ...demoHttp(service, { modules: [optionsHttp(views)], flags: { options: true } }),
  tradeRequests: { options: optionsTradeRequests(views) },
  startedMessage: `期权 AI 提案离线预览已启动（127.0.0.1:${port}），数据目录 ${dir}`,
  background: context => [
    (async () => {
      while (!context.stopped()) {
        try { await market.refresh(); } catch { /* ignore */ }
        try { await engine.refreshHealth(); } catch { /* ignore */ }
        try { await engine.reconcileOnce(); } catch { /* ignore */ }
        await context.pause(5_000);
      }
    })(),
  ],
  onStopped: async () => {
    await ai.close();
    await engine.close();
    try { optStore.close(); } catch { /* closed */ }
  },
});

let link = '';
for (let i = 0; i < 100 && !link; i += 1) {
  try { link = readFileSync(join(dir, 'access-url'), 'utf8').trim().split('\n').at(-1)!; }
  catch { await new Promise(resolve => setTimeout(resolve, 50)); }
}
process.stdout.write(link ? `登录链接：${link}\n登录后打开：http://127.0.0.1:${port}/#/options/ai\n` : '未能读到登录链接\n');
await run.done;
rmSync(dir, { recursive: true, force: true });
