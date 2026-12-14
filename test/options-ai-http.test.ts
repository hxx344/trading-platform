// HTTP integration tests for /api/options/ai* & POST /api/options/plans (mode: 'ai_custom'):
// session auth (401), CSRF header (403), read-only token refusal (403), rejecting forged client legs (400),
// and full end-to-end manual confirmation flow (refresh -> view -> plan -> task -> executed + buy-before-sell).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import type { AiRunner } from '../src/options/ai-runner.ts';
import { createOptionsAiService } from '../src/options/ai-service.ts';
import { DEFAULT_AI_SETTINGS } from '../src/options/ai-schema.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../src/options/ai-store.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { endedUnfilled, optionsViews } from '../src/service/options.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';

const ACCESS_TOKEN = 'options-ai-http-access-01';
const SESSION = 'options-ai-http-session-01';
const NEAR_CALL = symbolOf(102_000, 'C', '15NOV26');
const FAR_CALL = symbolOf(106_000, 'C', '22NOV26');

async function until(check: () => Promise<boolean> | boolean, ms = 6_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('期权 AI HTTP 端到端：鉴权、只读令牌拦截、禁止伪造腿参数，以及 提案->方案->确认下单->已执行 全链路', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-options-ai-http-'));
  const h = createHarness();
  bindAccounts(h.ex);
  let clock = FRIDAY;
  const now = () => clock;
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'http-ai-key', apiSecret: 'http-ai-secret' }, fetchImpl: async (url, init) => fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const optStore = openOptionsStore(join(dir, 'options.sqlite'));
  const aiStore = openOptionsAiStore(join(dir, OPTIONS_AI_DATABASE), { defaultQty: '0.1' });
  let aiRef: ReturnType<typeof createOptionsAiService> | null = null;
  const finishedWith: string[] = [];
  const engine = createOptionsEngine({
    client,
    market,
    store: optStore,
    uid: UID,
    now,
    notify: () => undefined,
    log: () => undefined,
    onTaskAccepted: task => {
      if (task.type === 'open' && task.aiProposalId) aiRef?.markExecuted(task.aiProposalId, task.id);
      else if (task.type === 'close') aiRef?.markCloseExecuted(task.id);
    },
    onTaskFinished: task => { finishedWith.push(task.status); if (endedUnfilled(task)) aiRef?.reopenUnfilled(task.id); },
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
    pollMs: 20,
    sampleMs: 40,
    settings: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  const runner: AiRunner = {
    provider: 'fake-agy',
    bin: 'fake-agy',
    async run() {
      return {
        ok: true,
        durationMs: 30,
        output: {
          action: 'open',
          title: '跨期看涨对角组合',
          strategyLabel: '跨期看涨对角价差',
          direction: 'bullish',
          confidence: 'high',
          marketAssessment: '期限结构陡峭',
          thesis: '卖近买远吃衰减',
          takeProfitCondition: '收益 40% 平仓',
          invalidationCondition: '跌破 95k 止损',
          riskNotes: '关注近月到期',
          legs: [
            { symbol: NEAR_CALL, side: 'Sell', qty: '0.1', rationale: '卖近月' },
            { symbol: FAR_CALL, side: 'Buy', qty: '0.1', rationale: '买远月' },
          ],
        },
      };
    },
  };
  const ai = createOptionsAiService({
    store: aiStore,
    market,
    client,
    engine,
    estimates: DEFAULT_ESTIMATES,
    hardLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000 },
    orderTimeoutMs: 600,
    dir,
    runner,
    now,
    manualCooldownMs: 0,
  });
  aiRef = ai;
  const readTokens = createReadTokens({ dir, now, log: () => undefined });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    session: SESSION,
    readTokens,
    views: { options: optionsViews(engine, ai) },
    log: () => undefined,
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await market.refresh();
    // 1) Unauthenticated -> 401
    assert.equal((await fetch(`${base}/api/options/ai`)).status, 401);

    // Login cookie
    const login = await fetch(`${base}/login?token=${ACCESS_TOKEN}`, { redirect: 'manual' });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
    const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie } });
    const post = (path: string, body: unknown = {}, withHeader = true) => fetch(`${base}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', ...(withHeader ? { 'x-pa-executor': '1' } : {}) },
      body: JSON.stringify(body),
    });

    // 2) Missing CSRF x-pa-executor header -> 403
    assert.equal((await post('/api/options/ai/refresh', {}, false)).status, 403);

    // 3) Read-only Bearer token refused on all /api/options/ai* routes
    const genRes = await post('/api/read-token/generate', { name: 'mcp-ro', scopes: [...READ_SCOPES] });
    assert.equal(genRes.status, 200);
    const { token: roToken } = await genRes.json() as { token: string };
    for (const [method, path] of [
      ['GET', '/api/options/ai'],
      ['GET', '/api/options/ai/notice'],
      ['POST', '/api/options/ai/refresh'],
      ['POST', '/api/options/ai/cancel'],
      ['POST', '/api/options/ai/settings'],
      ['POST', '/api/options/ai/proposals/0123456789abcdef/ignore'],
    ] as const) {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${roToken}`,
          ...(method === 'POST' ? { 'content-type': 'application/json', 'x-pa-executor': '1' } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      assert.equal(r.status, 403, `${method} ${path} 应对只读令牌返回 403`);
    }

    // 4) Settings save via HTTP
    const setRes = await post('/api/options/ai/settings', { expectedRevision: 0, ...DEFAULT_AI_SETTINGS, allowNakedShort: false });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json() as { revision: number }).revision, 1);

    // 5) Trigger analysis -> wait -> fetch latest proposal
    const refreshRes = await post('/api/options/ai/refresh', {});
    assert.equal(refreshRes.status, 200);
    let proposalId = '';
    await until(async () => {
      const data = await (await get('/api/options/ai')).json() as { running: unknown; latest: { proposal: { id: string; status: string } } | null };
      if (!data.running && data.latest?.proposal.status === 'active') {
        proposalId = data.latest.proposal.id;
        return true;
      }
      return false;
    });
    assert.match(proposalId, /^[0-9a-f]{16}$/);
    const noticeRes = await get('/api/options/ai/notice');
    assert.equal(noticeRes.status, 200);
    assert.equal((await noticeRes.json() as { pending: { id: string } | null }).pending?.id, proposalId, '导航提示指向这条有效提案');

    // 6) Client CANNOT inject forged customLegs into POST /api/options/plans
    const forged = await post('/api/options/plans', {
      operation: 'open',
      mode: 'ai_custom',
      proposalId,
      customLegs: [{ symbol: FAR_CALL, side: 'Sell', qty: '99' }],
    });
    assert.equal(forged.status, 400);

    // 6b) A confirmed task that ends without a fill (net limit refused before any order) hands the proposal back:
    // executed -> active again, so step 7 can bring the same proposal into a new plan.
    const failedPlan = await (await post('/api/options/plans', { operation: 'open', mode: 'ai_custom', proposalId })).json() as { planId: string; estimatedNetUsd: number };
    const failedRes = await post('/api/options/tasks', { planId: failedPlan.planId, requestId: 'http-ai-manual-00', confirmLive: true, minNetIncomeUsd: failedPlan.estimatedNetUsd + 1_000 });
    assert.equal(failedRes.status, 200);
    const failedTask = (await failedRes.json() as { taskId: string }).taskId;
    await until(() => engine.state().tasks[failedTask]?.status === 'failed');
    assert.equal(fake.calls.filter(c => c.path === '/v5/order/create').length, 0);
    const reopened = await (await get('/api/options/ai')).json() as { latest: { proposal: { id: string; status: string; taskId: string | null }; live: { executable: boolean; blockers: string[] } } };
    assert.equal(reopened.latest.proposal.id, proposalId);
    assert.equal(reopened.latest.proposal.status, 'active');
    assert.equal(reopened.latest.proposal.taskId, null);
    assert.deepEqual(reopened.latest.live.blockers, []);

    // 7) Build server-verified plan from proposalId -> submit manual confirmation task -> executes buy-before-sell
    const planRes = await post('/api/options/plans', { operation: 'open', mode: 'ai_custom', proposalId });
    assert.equal(planRes.status, 200);
    const plan = await planRes.json() as { planId: string; mode: string; crossExpiry: boolean; proposalId: string };
    assert.equal(plan.mode, 'ai_custom');
    assert.equal(plan.crossExpiry, true);
    assert.equal(plan.proposalId, proposalId);

    const taskRes = await post('/api/options/tasks', { planId: plan.planId, requestId: 'http-ai-manual-01', confirmLive: true });
    assert.equal(taskRes.status, 200);
    const { taskId } = await taskRes.json() as { taskId: string };
    await until(() => engine.state().tasks[taskId]?.status === 'completed');

    const orders = fake.calls.filter(c => c.path === '/v5/order/create').map(c => `${c.body!.side}:${c.body!.symbol}`);
    assert.deepEqual(orders, [`Buy:${FAR_CALL}`, `Sell:${NEAR_CALL}`]);

    // Proposal is automatically marked executed
    const afterView = await (await get('/api/options/ai')).json() as { proposals: { id: string; status: string; taskId: string }[] };
    const matched = afterView.proposals.find(p => p.id === proposalId)!;
    assert.equal(matched.status, 'executed');
    assert.equal(matched.taskId, taskId);
    // The end-of-task hook ran for both tasks; only an end state without any fill hands a proposal back.
    assert.deepEqual(finishedWith, ['failed', 'completed']);
    assert.deepEqual((['accepted', 'running', 'stopping', 'recovering', 'recovery_needed', 'completed', 'partial', 'stopped', 'failed'] as const).filter(status => endedUnfilled({ status })), ['stopped', 'failed']);

    // 8) Multi-group HTTP contract: open a 2nd concurrent AI group on puts, validate close groupId rules, close only group 1
    const NEAR_PUT = symbolOf(96_000, 'P', '15NOV26');
    const FAR_PUT = symbolOf(92_000, 'P', '22NOV26');
    const p2Id = '2222444466668888';
    aiStore.saveProposal({
      id: p2Id,
      runId: 'run2222222222222',
      createdAt: clock,
      expiresAt: clock + 86_400_000,
      trigger: 'manual',
      status: 'active',
      fingerprint: 'fp-second-group-00000001',
      output: {
        action: 'open',
        closeGroupId: null,
        title: '第二组看跌对角',
        strategyLabel: '跨期看跌对角价差',
        direction: 'neutral',
        confidence: 'medium',
        marketAssessment: '下方偏度高',
        thesis: '独立新增第二组',
        takeProfitCondition: '浮盈 40%',
        invalidationCondition: '跌破 90k',
        riskNotes: '控制总仓位',
        legs: [
          { symbol: NEAR_PUT, side: 'Sell', qty: '0.1', rationale: '卖近月 Put' },
          { symbol: FAR_PUT, side: 'Buy', qty: '0.1', rationale: '买远月 Put' },
        ],
      },
      snapshotIndex: 100_000,
      snapshotAt: clock,
      riskType: 'calendar_covered',
      crossExpiry: true,
      validationErrors: [],
      taskId: null,
      ignoredAt: null,
      executedAt: null,
    }, { supersedeOthers: true });

    // Open group 2 while group 1 is still tracked
    const plan2Res = await post('/api/options/plans', { operation: 'open', mode: 'ai_custom', proposalId: p2Id });
    assert.equal(plan2Res.status, 200);
    const plan2 = await plan2Res.json() as { planId: string };
    const task2Res = await post('/api/options/tasks', { planId: plan2.planId, requestId: 'http-ai-manual-02', confirmLive: true });
    assert.equal(task2Res.status, 200);
    const { taskId: task2Id } = await task2Res.json() as { taskId: string };
    await until(() => engine.state().tasks[task2Id]?.status === 'completed');

    // Validation checks on groupId parameter
    assert.equal((await post('/api/options/plans', { operation: 'open', groupId: taskId })).status, 400);
    assert.equal((await post('/api/options/plans', { operation: 'close', groupId: 'bad!' })).status, 400);
    const missingGroup = await post('/api/options/plans', { operation: 'close' });
    assert.equal(missingGroup.status, 409);
    assert.equal((await missingGroup.json() as { code: string }).code, 'group_required');

    // Close only group 1 -> group 2 stays tracked
    const close1Res = await post('/api/options/plans', { operation: 'close', groupId: taskId });
    assert.equal(close1Res.status, 200);
    const close1Plan = await close1Res.json() as { planId: string; closeGroupId: string };
    assert.equal(close1Plan.closeGroupId, taskId);
    const close1TaskRes = await post('/api/options/tasks', { planId: close1Plan.planId, requestId: 'http-ai-close-01', confirmLive: true });
    assert.equal(close1TaskRes.status, 200);
    const { taskId: close1TaskId } = await close1TaskRes.json() as { taskId: string };
    await until(() => engine.state().tasks[close1TaskId]?.status === 'completed');

    const stateAfter = await (await get('/api/options/state')).json() as { trackedGroups: { groupId: string }[] };
    assert.deepEqual(stateAfter.trackedGroups.map(g => g.groupId), [task2Id]);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await ai.close();
    try { optStore.close(); } catch { /* closed */ }
    h.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
