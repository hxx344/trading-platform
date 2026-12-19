// Offline regressions for handing an AI proposal back after its task ended without a fill (issue #157): the engine,
// options.sqlite, options-ai.sqlite and the AI service wired as createOptionsSupervisor wires them, restarted on the
// same files. Covers user and shutdown stops, the restart catch-up, the 5-proposal window, AI store faults, a throwing
// end-of-task hook and repeated catch-ups, counting the orders the fake venue received.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import type { AiRunner } from '../src/options/ai-runner.ts';
import type { AiProposalRecord, AiProposalStatus } from '../src/options/ai-schema.ts';
import { createOptionsAiService } from '../src/options/ai-service.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../src/options/ai-store.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { ACTIVE_STATUSES, createOptionsEngine, type TaskStatus } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import { optionsAiHooks, optionsViews, reopenUnfilledProposals } from '../src/service/options.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';

const NEAR_CALL = symbolOf(102_000, 'C', '15NOV26');
const FAR_CALL = symbolOf(106_000, 'C', '22NOV26');
const CREDENTIALS = { apiKey: 'ai-reopen-api-key-7f3a', apiSecret: 'ai-reopen-api-secret-9c1e' };
const OWNER = 'ai-reopen-session';
const STORE_FAULT = 'SQLITE_IOERR: disk I/O error';
const REOPENED = /未成交即结束，已恢复为可执行/;

const output = (action: 'open' | 'close') => ({
  action,
  title: action === 'open' ? '跨期看涨对角组合' : '平掉跟踪的对角组合',
  strategyLabel: '跨期看涨对角价差',
  direction: 'bullish',
  confidence: 'medium',
  marketAssessment: '期限结构陡峭',
  thesis: '卖近买远吃衰减',
  takeProfitCondition: '收益 40% 平仓',
  invalidationCondition: '跌破 95k 止损',
  riskNotes: '关注近月到期',
  legs: action === 'open'
    ? [
      { symbol: NEAR_CALL, side: 'Sell', qty: '0.1', rationale: '卖近月' },
      { symbol: FAR_CALL, side: 'Buy', qty: '0.1', rationale: '买远月' },
    ]
    : [],
});

async function until(check: () => boolean, ms = 6_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

const refused = (code: string) => (error: unknown) => error instanceof ContractError && error.code === code;

/** One deployment directory and one venue that outlive the service processes booted on them. */
function createWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'tp-options-ai-reopen-'));
  let clock = FRIDAY, idSeq = 0, requestSeq = 0;
  const now = () => clock;
  const fake = new FakeOptions(now);
  const logs: string[] = [];
  return {
    dir, fake, logs, now,
    next: { output: output('open') as unknown },
    advance: (ms: number) => { clock += ms; },
    newId: () => (++idSeq).toString(16).padStart(16, '0'),
    requestId: (kind: string) => `${kind}-${String(++requestSeq).padStart(6, '0')}`,
    creates: () => fake.calls.filter(call => call.path === '/v5/order/create').length,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
type World = ReturnType<typeof createWorld>;

interface BootOptions {
  optionsFile?: string;
  aiFile?: string;
  /** Checked on every call: a true answer makes that store call throw as a failing disk would. */
  failList?: () => boolean;
  failSave?: (record: AiProposalRecord) => boolean;
  finishedHookThrows?: boolean;
}

/** One service process: the options start of createOptionsSupervisor (engine hooks, AI service, catch-up), offline. */
function boot(w: World, { optionsFile = 'options.sqlite', aiFile = OPTIONS_AI_DATABASE, failList, failSave, finishedHookThrows = false }: BootOptions = {}) {
  const log = (line: string) => w.logs.push(line);
  const client = createOptionsClient({ credentials: CREDENTIALS, fetchImpl: async (url, init) => w.fake.fetch(url, init) });
  const market = createOptionMarket(client, { now: w.now });
  const optStore = openOptionsStore(join(w.dir, optionsFile));
  const aiStore = openOptionsAiStore(join(w.dir, aiFile), { defaultQty: '0.1', log });
  const { listProposals, saveProposal } = aiStore;
  Object.assign(aiStore, {
    listProposals: (limit?: number) => { if (failList?.()) throw new Error(STORE_FAULT); return listProposals(limit); },
    saveProposal: (record: AiProposalRecord, options?: { supersedeOthers?: boolean }) => { if (failSave?.(record)) throw new Error(STORE_FAULT); saveProposal(record, options); },
  });
  let aiRef: ReturnType<typeof createOptionsAiService> | null = null;
  const hooks = optionsAiHooks(() => aiRef);
  const engine = createOptionsEngine({
    client, market, store: optStore, uid: UID, now: w.now, notify: () => undefined, log,
    ...hooks,
    onTaskFinished: task => {
      if (finishedHookThrows) throw new Error('结束回调故障');
      hooks.onTaskFinished(task);
    },
    sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
    pollMs: 20,
    sampleMs: 40,
    settings: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  const runner: AiRunner = { provider: 'fake-agy', bin: 'fake-agy', run: async () => ({ ok: true, durationMs: 5, output: w.next.output }) };
  const ai = createOptionsAiService({
    store: aiStore, market, client, engine, estimates: DEFAULT_ESTIMATES, hardLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000 },
    orderTimeoutMs: 600, dir: w.dir, runner, notify: () => undefined, log, now: w.now, newId: w.newId, manualCooldownMs: 0,
  });
  aiRef = ai;
  // createOptionsSupervisor's start cannot run here (its account lock needs Linux); this is the order it calls these in.
  reopenUnfilledProposals(engine, ai);
  const views = optionsViews(engine, ai);
  const p = {
    engine, ai, views, market, aiStore, optStore,
    task: (id: string) => engine.state().tasks[id]!,
    proposal: (id: string) => ai.view().proposals.find(item => item.id === id)!,
    async propose(action: 'open' | 'close') {
      w.next.output = output(action);
      w.advance(1_000);
      await market.refresh();
      ai.refresh();
      await until(() => ai.view().running === null);
      const latest = ai.view().proposals[0]!;
      assert.equal(latest.status, 'active');
      return latest;
    },
    async execute(proposalId: string, extra: Record<string, unknown> = {}) {
      await market.refresh();
      const plan = await views.plan({ operation: 'open', mode: 'ai_custom', proposalId }) as { planId: string; estimatedNetUsd: number };
      return (await views.start({ planId: plan.planId, requestId: w.requestId('open'), confirmLive: true, ...extra }, OWNER) as { taskId: string }).taskId;
    },
    stop: (taskId: string) => views.stop(taskId, { requestId: w.requestId('stop') }, OWNER),
    settled: (id: string) => until(() => !ACTIVE_STATUSES.includes(engine.state().tasks[id]!.status)),
    /** A normal stop, as optionsLoops ends: the engine (stops its tasks) and the AI service (closes its store) together. */
    async close() {
      await Promise.allSettled([engine.close(), ai.close()]);
      optStore.close();
    },
    /** What a process that died now would leave behind: its persisted options state and proposals, copied to new files. */
    leaveBehind(files: { optionsFile: string; aiFile: string }) {
      const options = openOptionsStore(join(w.dir, files.optionsFile));
      try { options.save(structuredClone(optStore.load())); } finally { options.close(); }
      const proposals = openOptionsAiStore(join(w.dir, files.aiFile));
      try { for (const record of listProposals(20).reverse()) proposals.saveProposal(record); } finally { proposals.close(); }
      return files;
    },
  };
  return p;
}

const statusOf = (p: ReturnType<typeof boot>, id: string) => {
  const record = p.proposal(id);
  return { status: record.status, taskId: record.taskId };
};
const reopenLogs = (w: World) => w.logs.filter(line => REOPENED.test(line)).length;

test('开仓提案：用户停止零成交后恢复；重启补扫不重复恢复，再次执行的新任务关联在补扫后保持且不重发', async () => {
  const w = createWorld();
  w.fake.fillMode = 'rest';
  let p = boot(w);
  try {
    const { id } = await p.propose('open');
    const first = await p.execute(id);
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: first });
    await until(() => w.fake.orders.size === 1 && Object.keys(p.engine.state().journal).length === 1);
    p.stop(first);
    await p.settled(first);
    assert.equal(p.task(first).status, 'stopped');
    assert.ok([...w.fake.orders.values()].every(order => order.status === 'Cancelled' && order.cumExecQty === '0'));
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.equal(reopenLogs(w), 1);
    const sentBefore = w.creates();
    assert.equal(sentBefore, 1);

    await p.close();
    p = boot(w);
    assert.equal(p.task(first).status, 'stopped');
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.equal(reopenLogs(w), 1, '已恢复的提案在重启补扫时不再恢复一次');

    w.fake.fillMode = 'fill';
    const second = await p.execute(id);
    assert.notEqual(second, first);
    await p.settled(second);
    assert.equal(p.task(second).status, 'completed');
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: second });
    const sentAfter = w.creates();
    assert.equal(sentAfter, sentBefore + 2);

    for (let restart = 0; restart < 2; restart++) {
      await p.close();
      p = boot(w);
      assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: second }, '旧任务的补扫不覆盖新任务关联');
      assert.throws(() => p.ai.resolveOpenProposal(id), refused('proposal_inactive'));
    }
    assert.equal(w.creates(), sentAfter);
    assert.equal(reopenLogs(w), 1);
  } finally {
    await p.close();
    w.dispose();
  }
});

test('平仓提案：进程退出时任务未决，重启补扫不恢复；对账确认零成交停止后恢复，平仓不重发', async () => {
  const w = createWorld();
  let p = boot(w);
  try {
    const opening = await p.propose('open');
    const opened = await p.execute(opening.id);
    await p.settled(opened);
    assert.equal(p.task(opened).status, 'completed');

    const { id } = await p.propose('close');
    assert.equal(p.proposal(id).output.action, 'close');
    w.fake.fillMode = 'rest';
    await p.market.refresh();
    const plan = await p.views.plan({ operation: 'close' }) as { planId: string };
    const closing = (await p.views.start({ planId: plan.planId, requestId: w.requestId('close'), confirmLive: true }, OWNER) as { taskId: string }).taskId;
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: closing });
    await until(() => [...w.fake.orders.values()].some(order => order.reduceOnly && order.status === 'New'));
    const sent = w.creates();

    // The restarted process works on what the dead one left; the dead one is then stopped so that it sends nothing more.
    const files = p.leaveBehind({ optionsFile: 'options-restarted.sqlite', aiFile: 'ai-restarted.sqlite' });
    await p.close();
    p = boot(w, files);
    assert.ok(ACTIVE_STATUSES.includes(p.task(closing).status), `重启后平仓任务仍未决：${p.task(closing).status}`);
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: closing }, '未决任务在补扫时不恢复提案');

    await p.engine.reconcileOnce();
    assert.equal(p.task(closing).status, 'stopped');
    assert.ok([...w.fake.orders.values()].filter(order => order.reduceOnly).every(order => order.status === 'Cancelled' && order.cumExecQty === '0'));
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.equal(w.creates(), sent, '恢复与对账只撤单核对，不再发单');

    await p.close();
    p = boot(w, files);
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.deepEqual(statusOf(p, opening.id), { status: 'executed', taskId: opened }, '已成交的开仓提案不受补扫影响');
    assert.equal(reopenLogs(w), 1);
    assert.equal(w.creates(), sent);
  } finally {
    await p.close();
    w.dispose();
  }
});

test('部分成交、待人工核对与对账后部分成交的任务：结束与重启补扫都不恢复提案，也不重发', async () => {
  const w = createWorld();
  w.fake.fillMode = 'rest';
  w.fake.modes.set(FAR_CALL, 'partial');
  let p = boot(w);
  try {
    const { id } = await p.propose('open');
    const task = await p.execute(id);
    await until(() => Object.values(p.engine.state().journal).some(entry => entry.taskId === task && entry.filledQty !== '0'));
    p.stop(task);
    await p.settled(task);
    assert.equal(p.task(task).status, 'partial');
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: task });
    const sent = w.creates();
    await p.close();
    p = boot(w);
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: task });
    assert.equal(w.creates(), sent);
    assert.equal(reopenLogs(w), 0);
  } finally {
    await p.close();
    w.dispose();
  }

  const v = createWorld();
  v.fake.iocMode = 'lost';
  v.fake.failExecutions = true;
  let q = boot(v);
  try {
    const { id } = await q.propose('open');
    const task = await q.execute(id, { execution: 'taker' });
    await until(() => q.task(task).status === 'recovery_needed');
    assert.deepEqual(statusOf(q, id), { status: 'executed', taskId: task });
    const sent = v.creates();
    await q.close();
    q = boot(v);
    assert.ok(ACTIVE_STATUSES.includes(q.task(task).status));
    assert.deepEqual(statusOf(q, id), { status: 'executed', taskId: task }, '待人工核对的任务不恢复提案');
    v.fake.failExecutions = false;
    for (const order of v.fake.orders.values()) order.visible = true;
    await q.engine.reconcileOnce();
    assert.equal(q.task(task).status, 'partial' satisfies TaskStatus);
    assert.deepEqual(statusOf(q, id), { status: 'executed', taskId: task });
    await q.close();
    q = boot(v);
    assert.deepEqual(statusOf(q, id), { status: 'executed', taskId: task });
    assert.equal(v.creates(), sent);
    assert.equal(reopenLogs(v), 0);
  } finally {
    await q.close();
    v.dispose();
  }
});

test('最近 5 条窗口与较新记录：只有目标在窗口内且其后全为无效时，重启补扫才恢复', async () => {
  const w = createWorld();
  let p = boot(w);
  let base: AiProposalRecord;
  let task: string;
  try {
    base = await p.propose('open');
    const plan = await p.views.plan({ operation: 'open', mode: 'ai_custom', proposalId: base.id }) as { planId: string; estimatedNetUsd: number };
    task = (await p.views.start({ planId: plan.planId, requestId: w.requestId('open'), confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd + 1_000 }, OWNER) as { taskId: string }).taskId;
    await p.settled(task);
    assert.equal(p.task(task).status, 'failed');
    assert.equal(w.creates(), 0);
  } finally {
    await p.close();
  }
  const cases: { name: string; newer: AiProposalStatus[]; reopened: boolean }[] = [
    { name: 'fifth-invalid', newer: ['invalid', 'invalid', 'invalid', 'invalid'], reopened: true },
    { name: 'sixth-invalid', newer: ['invalid', 'invalid', 'invalid', 'invalid', 'invalid'], reopened: false },
    { name: 'newer-active', newer: ['active'], reopened: false },
    { name: 'newer-ignored', newer: ['ignored'], reopened: false },
    { name: 'newer-superseded', newer: ['superseded'], reopened: false },
    { name: 'fifth-one-ignored', newer: ['invalid', 'ignored', 'invalid', 'invalid'], reopened: false },
    { name: 'newer-executed', newer: ['executed'], reopened: false },
  ];
  try {
    for (const { name, newer, reopened } of cases) {
      const aiFile = `ai-${name}.sqlite`;
      const seed = openOptionsAiStore(join(w.dir, aiFile));
      const target: AiProposalRecord = { ...base!, id: w.newId(), createdAt: base!.createdAt + 1, status: 'executed', taskId: task!, executedAt: base!.createdAt + 1 };
      seed.saveProposal(target);
      newer.forEach((status, index) => seed.saveProposal({
        ...base!, id: w.newId(), createdAt: target.createdAt + 1 + index, status,
        taskId: status === 'executed' ? 'other-task-0001' : null, executedAt: status === 'executed' ? target.createdAt : null,
      }));
      seed.close();
      const restarted = boot(w, { aiFile });
      try {
        assert.equal(restarted.ai.view().proposals.findIndex(item => item.id === target.id), newer.length, name);
        assert.deepEqual(statusOf(restarted, target.id), reopened ? { status: 'active', taskId: null } : { status: 'executed', taskId: task! }, name);
        if (reopened) assert.equal(restarted.ai.resolveOpenProposal(target.id).proposalId, target.id);
        else assert.throws(() => restarted.ai.resolveOpenProposal(target.id), refused('proposal_inactive'), name);
        assert.equal(restarted.ai.view().proposals.filter(item => item.status === 'active').length, newer.includes('active') || reopened ? 1 : 0, name);
      } finally {
        await restarted.close();
      }
    }
    assert.equal(w.creates(), 0);
  } finally {
    w.dispose();
  }
});

test('AI 库读写异常：任务收尾与启动补扫只记日志，不向外失败；修复后重启恢复，落库与页面读取一致且日志不含凭据', async () => {
  const w = createWorld();
  let armed = false, listFails = false;
  let p = boot(w, { failSave: record => armed && record.status === 'active' });
  try {
    const { id } = await p.propose('open');
    armed = true;
    const plan = await p.views.plan({ operation: 'open', mode: 'ai_custom', proposalId: id }) as { planId: string; estimatedNetUsd: number };
    const task = (await p.views.start({ planId: plan.planId, requestId: w.requestId('open'), confirmLive: true, minNetIncomeUsd: plan.estimatedNetUsd + 1_000 }, OWNER) as { taskId: string }).taskId;
    await p.settled(task);
    assert.equal(p.task(task).status, 'failed');
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: task }, '恢复写入失败时提案保持已提交执行');
    assert.equal(w.logs.filter(line => line === `期权 AI 提案恢复可执行失败：${STORE_FAULT}`).length, 1);
    await p.close();

    listFails = true;
    p = boot(w, { failList: () => listFails });
    listFails = false;
    assert.equal(w.logs.filter(line => line === `期权 AI 提案恢复可执行失败：${STORE_FAULT}`).length, 2, '启动补扫读取失败只记日志');
    assert.equal(p.views.state().busy, false);
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: task });
    await p.close();

    p = boot(w);
    const page = p.views.ai();
    const shown = page.proposals.find(item => item.id === id)!;
    assert.deepEqual([shown.status, shown.taskId, shown.executedAt], ['active', null, null]);
    assert.equal(page.latest?.proposal.id, id);
    const reader = openOptionsAiStore(join(w.dir, OPTIONS_AI_DATABASE));
    try { assert.deepEqual(reader.getProposal(id), shown); } finally { reader.close(); }
    await p.market.refresh();
    const again = await p.views.plan({ operation: 'open', mode: 'ai_custom', proposalId: id }) as { proposalId: string };
    assert.equal(again.proposalId, id);
    assert.equal(w.creates(), 0);
    assert.equal(reopenLogs(w), 1);

    const leaks = [CREDENTIALS.apiKey, CREDENTIALS.apiSecret, UID];
    assert.deepEqual(w.logs.filter(line => leaks.some(secret => line.includes(secret))), []);
  } finally {
    await p.close();
    w.dispose();
  }
});

test('结束回调抛错与服务停止时 AI 库已关闭：提案等重启补扫恢复，重复补扫只恢复一次且不重发', async () => {
  const w = createWorld();
  w.fake.fillMode = 'rest';
  let p = boot(w, { finishedHookThrows: true });
  try {
    const { id } = await p.propose('open');
    const first = await p.execute(id);
    await until(() => w.fake.orders.size === 1);
    p.stop(first);
    await p.settled(first);
    assert.equal(p.task(first).status, 'stopped');
    assert.ok(w.logs.includes('期权任务结束回调失败：结束回调故障'));
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: first });
    const sent = w.creates();
    await p.close();

    for (let restart = 0; restart < 2; restart++) {
      p = boot(w);
      assert.equal(p.task(first).status, 'stopped');
      assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
      assert.equal(reopenLogs(w), 1, '重复补扫只恢复一次');
      if (restart === 0) await p.close();
    }
    assert.equal(w.creates(), sent);

    const second = await p.execute(id);
    await until(() => w.fake.orders.size === 2);
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: second });
    const resent = w.creates();
    assert.equal(resent, sent + 1);
    // optionsLoops closes the engine and the AI service together: the store is gone by the time the task ends.
    await p.close();
    const reader = openOptionsAiStore(join(w.dir, OPTIONS_AI_DATABASE));
    try { assert.deepEqual([reader.getProposal(id)?.status, reader.getProposal(id)?.taskId], ['executed', second]); } finally { reader.close(); }
    p = boot(w);
    assert.equal(p.task(second).status, 'stopped');
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.equal(reopenLogs(w), 2);
    await p.close();
    p = boot(w);
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null });
    assert.equal(reopenLogs(w), 2);
    assert.equal(w.creates(), resent);
  } finally {
    await p.close();
    w.dispose();
  }
});

test('平仓提案对手价 IOC：零成交失败后恢复可执行，部分成交不恢复', async () => {
  const w = createWorld();
  let p = boot(w);
  try {
    const opening = await p.propose('open');
    const opened = await p.execute(opening.id);
    await p.settled(opened);
    assert.equal(p.task(opened).status, 'completed');

    const { id } = await p.propose('close');
    assert.equal(p.proposal(id).output.action, 'close');

    // 1) Taker close IOC zero fill -> failed -> proposal reopens to active.
    w.fake.iocMode = 'rest';
    await p.market.refresh();
    const firstPlan = await p.views.plan({ operation: 'close' }) as { planId: string; taker?: { maxNetCostUsd: number } };
    assert.ok(firstPlan.taker);
    const failedClose = (await p.views.start({ planId: firstPlan.planId, requestId: w.requestId('close-taker-0'), confirmLive: true, execution: 'taker' }, OWNER) as { taskId: string }).taskId;
    await p.settled(failedClose);
    assert.equal(p.task(failedClose).status, 'failed');
    assert.deepEqual(statusOf(p, id), { status: 'active', taskId: null }, '对手价平仓零成交失败后应恢复平仓提案');

    // 2) Taker close IOC partial fill -> partial -> proposal stays executed.
    w.fake.iocMode = 'partial';
    await p.market.refresh();
    const secondPlan = await p.views.plan({ operation: 'close' }) as { planId: string; taker?: { maxNetCostUsd: number } };
    assert.ok(secondPlan.taker);
    const partialClose = (await p.views.start({ planId: secondPlan.planId, requestId: w.requestId('close-taker-half'), confirmLive: true, execution: 'taker' }, OWNER) as { taskId: string }).taskId;
    await p.settled(partialClose);
    assert.equal(p.task(partialClose).status, 'partial');
    assert.deepEqual(statusOf(p, id), { status: 'executed', taskId: partialClose }, '对手价平仓部分成交后不得恢复提案');
  } finally {
    await p.close();
    w.dispose();
  }
});
