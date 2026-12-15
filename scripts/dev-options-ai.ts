// 期权模块「AI 提案」（agy -p + 跨到期日组合手动确认）的离线本地预览：
// 不联网、不用密钥、仅监听 127.0.0.1；按顺序演示：
//   第 1 次分析：跨到期日看涨对角组合（可执行、带入 PlanDialog 确认开仓）
//   第 2 次分析：同到期日牛市看涨价差（展示单一到期日 SVG 到期盈亏图，可忽略）
//   第 3 次分析：暂且观望（精简无腿视图，过滤占位提示，展示观察条件）
//   第 4 次分析：服务端风控拦截提案（无效合约，确认按钮禁用）
//   第 5 次分析：agy 凭据过期横幅与恢复指引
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
          closeGroupId: '',
          title: '卖近 102k Call + 买远 106k Call',
          strategyLabel: '跨期看涨对角',
          direction: 'bullish',
          confidence: 'high',
          marketAssessment: 'BTC 100,000，近月 ATM IV 高于远月且偏度陡峭。',
          thesis: '卖近月高估时间价值、买远月封顶保护，温和看涨同时收 Theta。',
          takeProfitCondition: '浮盈达最大支出 40%，或近月剩余 < 80 USD',
          invalidationCondition: 'BTC 跌破 93,000 或近月 IV > 85%',
          riskNotes: '近月到期前 Gamma 放大，需及时决定展期或整组平仓',
          legs: [
            { symbol: NEAR_CALL, side: 'Sell', qty: '0.1', rationale: '卖近收时间价值' },
            { symbol: FAR_CALL, side: 'Buy', qty: '0.1', rationale: '买远封顶保护' },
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
          closeGroupId: '',
          title: '22NOV 100k / 106k 看涨价差',
          strategyLabel: '牛市看涨价差',
          direction: 'bullish',
          confidence: 'medium',
          marketAssessment: 'BTC 站稳 100k，22NOV 看涨垂直价差赔率清晰。',
          thesis: '买平值卖虚值降低权利金支出，博弈温和突破并锁定最大亏损。',
          takeProfitCondition: 'BTC > 105,000 或浮盈达最大盈利 60%',
          invalidationCondition: 'BTC < 95,000 且剩余不足 3 天',
          riskNotes: '无额外风险',
          legs: [
            { symbol: SAME_BUY_CALL, side: 'Buy', qty: '0.1', rationale: '买平值获取上行' },
            { symbol: SAME_SELL_CALL, side: 'Sell', qty: '0.1', rationale: '卖虚值降低成本' },
          ],
        },
      };
    }
    if (step === 3) {
      return {
        ok: true,
        durationMs: 60,
        output: {
          action: 'wait',
          closeGroupId: '',
          title: 'IV/RV 持平，暂且观望',
          strategyLabel: '空仓观望',
          direction: 'neutral',
          confidence: 'medium',
          marketAssessment: '近月 IV 与 14D RV 接近，期限结构平坦无明显错价。',
          thesis: '缺乏赔率优势且临近宏观数据，暂不出手避免点差磨损。',
          takeProfitCondition: '不适用',
          invalidationCondition: 'BTC 突破 103k/97k 或近月 IV 偏离 RV > 8%',
          riskNotes: '无额外风险',
          legs: [],
        },
      };
    }
    if (step === 4) {
      return {
        ok: true,
        durationMs: 60,
        output: {
          action: 'open',
          closeGroupId: '',
          title: '演示风控拦截：无效合约',
          strategyLabel: '风控拦截演示',
          direction: 'neutral',
          confidence: 'low',
          marketAssessment: '演示服务端逐条合约复核拦截机制。',
          thesis: '模型返回不在链上的合约时，服务端直接拦截并禁用下单按钮。',
          takeProfitCondition: '不适用',
          invalidationCondition: '不适用',
          riskNotes: '仅用于验证拦截态展示',
          legs: [
            { symbol: 'BTC-29DEC29-999000-C', side: 'Buy', qty: '0.1', rationale: '链上不存在的测试合约' },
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
const { binance, bybit } = createSimulatedVenues(Date.now);
const service = createExecutor({ store, connectors: [binance, bybit] });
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
