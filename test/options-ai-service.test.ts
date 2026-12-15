// Tests for OptionsAiService: single-flight, manual cooldown, L202 runId-scoped cancel, live re-evaluation,
// invalid proposal marking, ignore/execute memory updates, scheduled tick, auth_expired pause + single Feishu alert +
// recovery notice, 6h fingerprint dedup, optimistic lock conflict, and 503 store degradation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../src/options/strategy.ts';
import type { AiRunRequest, AiRunResult, AiRunner } from '../src/options/ai-runner.ts';
import { createOptionsAiService } from '../src/options/ai-service.ts';
import { DEFAULT_AI_SETTINGS } from '../src/options/ai-schema.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../src/options/ai-store.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from './options-fake.ts';

const NEAR_CALL = symbolOf(102_000, 'C', '15NOV26');
const FAR_CALL = symbolOf(106_000, 'C', '22NOV26');

const validCrossExpiryOutput = (overrides: Record<string, unknown> = {}) => ({
  action: 'open',
  title: '卖近月 102k Call 买远月 106k Call 对角',
  strategyLabel: '跨期看涨对角价差',
  direction: 'bullish',
  confidence: 'medium',
  marketAssessment: '近月隐波高于远月，适合卖出近月保护远月',
  thesis: '获取近月时间衰减并保留远月上行保护',
  takeProfitCondition: '组合浮盈达 40% 平仓',
  invalidationCondition: '跌破 95000 止损',
  riskNotes: '临近近月到期注意 Gamma 放大',
  legs: [
    { symbol: NEAR_CALL, side: 'Sell', qty: '0.1', rationale: '卖出近月高估权利金' },
    { symbol: FAR_CALL, side: 'Buy', qty: '0.1', rationale: '远月多腿覆盖上行风险' },
  ],
  ...overrides,
});

const refused = (status: number, code: string) => (error: unknown) =>
  error instanceof ContractError && error.status === status && error.code === code;

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function makeEnv(runImpl: (req: AiRunRequest) => Promise<AiRunResult>, { hardLimits = { maxRiskUsd: 2_000, maxMarginUsd: 4_000 }, manualCooldownMs = 15_000, breakAiStore = false } = {}) {
  let clock = FRIDAY;
  const now = () => clock;
  const advance = (ms: number) => { clock += ms; };
  const fake = new FakeOptions(now);
  const client = createOptionsClient({ credentials: { apiKey: 'ai-svc-key', apiSecret: 'ai-svc-secret' }, fetchImpl: async (url, init) => fake.fetch(url, init) });
  const market = createOptionMarket(client, { now });
  const dir = mkdtempSync(join(tmpdir(), 'tp-ai-service-'));
  const optStore = openOptionsStore(join(dir, 'options.sqlite'));
  const notices: string[] = [];
  const logs: string[] = [];
  const engine = createOptionsEngine({
    client,
    market,
    store: optStore,
    uid: UID,
    now,
    notify: () => undefined,
    log: line => logs.push(line),
    settings: { maxRiskUsd: hardLimits.maxRiskUsd, maxMarginUsd: hardLimits.maxMarginUsd, legQty: '0.1', strategyMode: 'iron_condor', orderTimeoutMs: 600, estimates: DEFAULT_ESTIMATES },
  });
  const aiDbPath = join(dir, OPTIONS_AI_DATABASE);
  if (breakAiStore) mkdirSync(aiDbPath);
  const aiStore = openOptionsAiStore(aiDbPath, { defaultQty: '0.1', log: line => logs.push(line) });
  const runner: AiRunner = { provider: 'fake-agy', bin: 'fake-agy', run: runImpl };
  let idSeq = 0;
  const service = createOptionsAiService({
    store: aiStore,
    market,
    client,
    engine,
    estimates: DEFAULT_ESTIMATES,
    hardLimits,
    orderTimeoutMs: 600,
    dir,
    runner,
    notify: text => notices.push(text),
    log: line => logs.push(line),
    now,
    newId: () => (++idSeq).toString(16).padStart(16, '0'),
    manualCooldownMs,
  });
  return {
    fake,
    market,
    engine,
    aiStore,
    service,
    notices,
    logs,
    now,
    advance,
    async dispose() {
      await service.close();
      try { optStore.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('手动刷新单飞锁、冷却、L202 按 runId 精确中止，以及正常生成跨期提案与忽略/执行记入记忆', async () => {
  let releaseGate!: () => void;
  let gate: Promise<void> | null = new Promise(resolve => { releaseGate = resolve; });
  let mode: 'ok' | 'wait-abort' = 'wait-abort';

  const env = makeEnv(async req => {
    if (mode === 'wait-abort' && gate) {
      await new Promise<void>(resolve => {
        if (req.signal.aborted) return resolve();
        req.signal.addEventListener('abort', () => resolve(), { once: true });
        gate!.then(resolve);
      });
      if (req.signal.aborted) return { ok: false, kind: 'cancelled', message: '分析已取消', durationMs: 5 };
    }
    return { ok: true, output: validCrossExpiryOutput(), durationMs: 42 };
  });

  try {
    await env.market.refresh();
    // Start first run -> busy blocks second refresh; wrong runId refused (L202); matching runId cancels it
    const first = env.service.refresh();
    assert.throws(() => env.service.refresh(), refused(409, 'ai_busy'));
    assert.throws(() => env.service.cancel('ffffffffffffffff'), refused(409, 'run_mismatch'));
    assert.deepEqual(env.service.cancel(first.runId), { cancelled: true, runId: first.runId });
    releaseGate();
    gate = null;
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().runs[0]!.status, 'cancelled');

    // Cooldown enforced within 15s
    assert.throws(() => env.service.refresh(), refused(409, 'ai_cooldown'));

    // After cooldown: generates active cross-expiry proposal, sends Feishu notice
    env.advance(16_000);
    await env.market.refresh();
    mode = 'ok';
    const second = env.service.refresh();
    await until(() => env.service.view().running === null);
    const v = env.service.view();
    assert.equal(v.runs[0]!.id, second.runId);
    assert.equal(v.runs[0]!.status, 'succeeded');
    assert.ok(v.latest !== null);
    assert.equal(v.latest.proposal.status, 'active');
    assert.equal(v.latest.proposal.crossExpiry, true);
    assert.equal(v.latest.live?.executable, true);
    assert.equal(v.latest.live?.evaluation?.riskType, 'calendar_covered');
    assert.equal(env.notices.length, 1);
    assert.match(env.notices[0]!, /^期权 AI 提案：建议开仓/);
    assert.match(env.notices[0]!, /卖 0\.1 .*、买 0\.1 /);

    // resolveOpenProposal returns server-side legs & limits
    const resolved = env.service.resolveOpenProposal(v.latest.proposal.id);
    assert.equal(resolved.customLegs.length, 2);
    assert.equal(resolved.customLegs[0]!.symbol, NEAR_CALL);

    // Same fingerprint within 6h does NOT send duplicate Feishu alert; prior active proposal becomes superseded
    env.advance(20_000);
    await env.market.refresh();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.notices.length, 1, '6 小时内同指纹提案不重复发飞书');
    const proposals = env.service.view().proposals;
    assert.equal(proposals[0]!.status, 'active');
    assert.equal(proposals[1]!.status, 'superseded');
    assert.throws(() => env.service.resolveOpenProposal(proposals[1]!.id), refused(409, 'proposal_inactive'));

    // Ignore proposal updates status & memory
    const ignored = env.service.ignoreProposal(proposals[0]!.id);
    assert.equal(ignored.status, 'ignored');
    assert.equal(env.service.view().memory.recent[0]!.outcomeNote, '用户已忽略此提案');
    assert.throws(() => env.service.resolveOpenProposal(proposals[0]!.id), refused(409, 'proposal_inactive'));

    // New proposal -> markExecuted updates status & memory
    env.advance(20_000);
    await env.market.refresh();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const activeId = env.service.view().latest!.proposal.id;
    env.service.markExecuted(activeId, 'task-999');
    const afterExec = env.service.view().proposals.find(p => p.id === activeId)!;
    assert.equal(afterExec.status, 'executed');
    assert.equal(afterExec.taskId, 'task-999');
    assert.match(env.service.view().memory.recent[0]!.outcomeNote!, /task-999/);

    // A task that ended unfilled reopens only the proposal it was marked with, and only while nothing valid came after it
    env.service.reopenUnfilled('task-000');
    assert.equal(env.service.view().proposals.find(p => p.id === activeId)!.status, 'executed');
    env.service.reopenUnfilled('task-999');
    const reopened = env.service.view().proposals.find(p => p.id === activeId)!;
    assert.deepEqual([reopened.status, reopened.taskId, reopened.executedAt], ['active', null, null]);
    assert.equal(env.service.resolveOpenProposal(activeId).proposalId, activeId);
    env.service.markExecuted(activeId, 'task-1000');
    env.advance(20_000);
    await env.market.refresh();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    env.service.reopenUnfilled('task-1000');
    assert.equal(env.service.view().proposals.find(p => p.id === activeId)!.status, 'executed', '已有更新的提案时不恢复旧提案');
  } finally {
    await env.dispose();
  }
});

test('服务端风控拦截无效提案、wait/hold 不发飞书、乐观锁防覆盖', async () => {
  let nextOutput: unknown = validCrossExpiryOutput({
    legs: [{ symbol: 'BTC-99DEC29-999000-C', side: 'Buy', qty: '0.1', rationale: '不存在合约' }],
  });
  const env = makeEnv(async () => ({ ok: true, output: nextOutput, durationMs: 15 }), { manualCooldownMs: 0 });
  try {
    await env.market.refresh();
    // 1) Invalid contract -> saved as status='invalid', never executable, no Feishu alert
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const v1 = env.service.view();
    assert.equal(v1.latest!.proposal.status, 'invalid');
    assert.ok(v1.latest!.proposal.validationErrors.some(msg => msg.includes('不在当前 Bybit 期权链中')));
    assert.equal(v1.latest!.live!.executable, false);
    assert.equal(env.notices.length, 0);
    assert.throws(() => env.service.resolveOpenProposal(v1.latest!.proposal.id), refused(409, 'proposal_inactive'));

    // 2) wait action -> active proposal, not executable, silent (no Feishu)
    nextOutput = validCrossExpiryOutput({ action: 'wait', legs: [] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().latest!.proposal.status, 'active');
    assert.equal(env.service.view().latest!.live!.executable, false);
    assert.equal(env.notices.length, 0);

    // 3) Optimistic lock on settings (L089)
    const rev0 = env.service.view().revision;
    const saved = env.service.saveSettings({ expectedRevision: rev0, ...DEFAULT_AI_SETTINGS, allowNakedShort: false });
    assert.equal(saved.revision, rev0 + 1);
    assert.throws(
      () => env.service.saveSettings({ expectedRevision: rev0, ...DEFAULT_AI_SETTINGS, intervalMinutes: 120 }),
      refused(409, 'config_changed'),
    );

    // 4) A newer analysis that came out invalid never replaced the executed proposal: an unfilled task still reopens it
    nextOutput = validCrossExpiryOutput();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const executedId = env.service.view().latest!.proposal.id;
    assert.equal(env.service.view().latest!.proposal.status, 'active');
    env.service.markExecuted(executedId, 'task-a');
    nextOutput = validCrossExpiryOutput({ legs: [{ symbol: 'BTC-99DEC29-999000-C', side: 'Buy', qty: '0.1', rationale: '不存在合约' }] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.deepEqual(env.service.view().proposals.slice(0, 2).map(p => p.status), ['invalid', 'executed']);
    env.service.reopenUnfilled('task-a');
    assert.equal(env.service.view().proposals.find(p => p.id === executedId)!.status, 'active');
    assert.equal(env.service.view().latest!.proposal.id, executedId);
  } finally {
    await env.dispose();
  }
});

test('定时巡检与凭据过期闭环：auth_expired 自动停定时、同一轮只告警一次，手动成功恢复通知', async () => {
  let failAuth = true;
  const env = makeEnv(async () => failAuth
    ? { ok: false, kind: 'auth_expired', message: 'Authentication required', durationMs: 12 }
    : { ok: true, output: validCrossExpiryOutput({ action: 'hold', legs: [] }), durationMs: 25 },
  { manualCooldownMs: 0 });

  try {
    await env.market.refresh();
    // Enable scheduled tick
    env.service.saveSettings({ expectedRevision: 0, ...DEFAULT_AI_SETTINGS, enabled: true, intervalMinutes: 60 });
    assert.equal(env.service.view().settings.enabled, true);

    // Tick triggers scheduled run -> auth_expired -> auto-disables schedule + sends 1 fault alert
    await env.service.tick();
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().auth.ok, false);
    assert.equal(env.service.view().settings.enabled, false, 'auth_expired 后自动关闭定时分析');
    assert.equal(env.notices.filter(t => t.startsWith('期权 AI 异常：')).length, 1);

    // Second manual attempt while still expired -> does NOT spam duplicate auth alert in same episode
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.notices.filter(t => t.startsWith('期权 AI 异常：')).length, 1);

    // Further tick does nothing while auth is expired
    env.advance(120 * 60_000);
    await env.market.refresh();
    await env.service.tick();
    assert.equal(env.service.view().running, null);

    // Manual retry succeeds after user re-logged in -> clears auth error & sends recovery notice
    failAuth = false;
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().auth.ok, true);
    assert.ok(env.notices.some(t => t.includes('agy 登录凭据已恢复')));
  } finally {
    await env.dispose();
  }
});

test('options-ai.sqlite 打不开时优雅降级：view 标明不可用，写操作答 503 ai_store_unavailable', async () => {
  const env = makeEnv(async () => ({ ok: true, output: validCrossExpiryOutput(), durationMs: 10 }), { breakAiStore: true });
  try {
    await env.market.refresh();
    const v = env.service.view();
    assert.equal(v.available, false);
    assert.ok(v.storeError && v.storeError.includes('options-ai.sqlite'));
    assert.throws(() => env.service.refresh(), refused(503, 'ai_store_unavailable'));
    assert.throws(() => env.service.saveSettings({ expectedRevision: 0, ...DEFAULT_AI_SETTINGS }), refused(503, 'ai_store_unavailable'));
    assert.throws(() => env.service.ignoreProposal('0123456789abcdef'), refused(503, 'ai_store_unavailable'));
    assert.throws(() => env.service.resolveOpenProposal('0123456789abcdef'), refused(503, 'ai_store_unavailable'));
  } finally {
    await env.dispose();
  }
});

test('运行期写库失败不触发未处理拒绝也不卡死单飞锁（P0-2），分析中收紧设置即时生效（P2-1）', async () => {
  // 1) Tighten settings mid-run (notifyFeishu=false) with healthy DB -> applies to finished run, zero Feishu sent
  let release1!: () => void;
  const gate1 = new Promise<void>(resolve => { release1 = resolve; });
  const env1 = makeEnv(async () => {
    await gate1;
    return { ok: true, output: validCrossExpiryOutput(), durationMs: 20 };
  }, { manualCooldownMs: 0 });
  try {
    await env1.market.refresh();
    env1.service.refresh();
    env1.service.saveSettings({ expectedRevision: 0, ...DEFAULT_AI_SETTINGS, notifyFeishu: false });
    release1();
    await until(() => env1.service.view().running === null);
    assert.equal(env1.service.view().latest?.proposal.status, 'active');
    assert.equal(env1.notices.length, 0, '分析期间关闭飞书后不得再推送');
  } finally {
    await env1.dispose();
  }

  // 2) Runtime SQLite unavailable/closed mid-run -> zero unhandledRejection, releases activeRun, never notifies unsaved proposal
  let release2!: () => void;
  const gate2 = new Promise<void>(resolve => { release2 = resolve; });
  const env2 = makeEnv(async () => {
    await gate2;
    return { ok: true, output: validCrossExpiryOutput(), durationMs: 20 };
  }, { manualCooldownMs: 0 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    await env2.market.refresh();
    env2.service.refresh();
    env2.aiStore.close();
    release2();
    await until(() => env2.service.view().running === null);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, '运行期 SQLite 异常绝不能产生 unhandledRejection');
    assert.equal(env2.notices.length, 0, '未持久化的提案不得推送飞书');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    await env2.dispose();
  }
});

test('多组持仓下的 AI 服务校验：允许不重叠新开仓、拦截同合约重叠、校验 closeGroupId 与 all 逐组标记执行', async () => {
  const NEAR_PUT = symbolOf(96_000, 'P', '15NOV26');
  const FAR_PUT = symbolOf(92_000, 'P', '22NOV26');
  let nextOutput: Record<string, unknown> = validCrossExpiryOutput();
  const env = makeEnv(async () => ({ ok: true, output: nextOutput, durationMs: 20 }), { manualCooldownMs: 0 });
  try {
    await env.market.refresh();
    // Seed 1 tracked group on NEAR_CALL + FAR_CALL
    env.engine.state().trackedGroups = {
      group11111111: { [`${NEAR_CALL}|Sell`]: '0.1', [`${FAR_CALL}|Buy`]: '0.1' },
    };
    env.engine.state().tracked = {
      groupId: 'group11111111',
      sizes: { [`${NEAR_CALL}|Sell`]: '0.1', [`${FAR_CALL}|Buy`]: '0.1' },
    };

    // 1) Overlapping open proposal -> blocked as invalid
    nextOutput = validCrossExpiryOutput();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const overlap = env.service.view().latest!.proposal;
    assert.equal(overlap.status, 'invalid');
    assert.ok(overlap.validationErrors.some(e => e.includes('跨组复用')));

    // 2) Non-overlapping open proposal while holding group1 -> active & executable!
    nextOutput = validCrossExpiryOutput({
      title: '新增看跌对角组合',
      legs: [
        { symbol: NEAR_PUT, side: 'Sell', qty: '0.1', rationale: '卖近月 Put' },
        { symbol: FAR_PUT, side: 'Buy', qty: '0.1', rationale: '买远月 Put 保护' },
      ],
    });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const nonOverlap = env.service.view().latest!;
    assert.equal(nonOverlap.proposal.status, 'active');
    assert.equal(nonOverlap.live!.executable, true);
    assert.deepEqual(nonOverlap.live!.blockers, []);

    // 3) Single group close omitting closeGroupId -> auto-normalized to group11111111
    nextOutput = validCrossExpiryOutput({ action: 'close', closeGroupId: '', legs: [] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const singleClose = env.service.view().latest!;
    assert.equal(singleClose.proposal.status, 'active');
    assert.equal(singleClose.proposal.output.closeGroupId, 'group11111111');
    for (let i = 1; i <= 5; i++) {
      env.aiStore.saveProposal({ ...singleClose.proposal, id: String(i).padStart(16, 'f'), status: 'invalid', createdAt: singleClose.proposal.createdAt + i });
    }
    assert.equal(env.service.view().proposals[5]!.id, singleClose.proposal.id);
    assert.equal(env.service.notice().pending?.id, singleClose.proposal.id);
    // Closing a DIFFERENT group does not mark it executed; closing target group does
    env.service.markCloseExecuted('close-wrong', 'group22222222');
    assert.equal(env.service.view().proposals.find(p => p.id === singleClose.proposal.id)!.status, 'active');
    env.service.markCloseExecuted('close-right', 'group11111111');
    assert.equal(env.service.notice().pending, null, '第六条有效提案受理后立即撤下提示');
    env.advance(6);
    assert.equal(env.service.view().proposals.find(p => p.id === singleClose.proposal.id)!.status, 'executed');

    // 4) Two tracked groups: close omitting closeGroupId -> invalid; unknown groupId -> invalid
    env.engine.state().trackedGroups = {
      group11111111: { [`${NEAR_CALL}|Sell`]: '0.1' },
      group22222222: { [`${NEAR_PUT}|Sell`]: '0.1' },
    };
    env.engine.state().tracked = {
      groupId: 'group11111111',
      sizes: { [`${NEAR_CALL}|Sell`]: '0.1', [`${NEAR_PUT}|Sell`]: '0.1' },
    };
    nextOutput = validCrossExpiryOutput({ action: 'close', closeGroupId: '', legs: [] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().proposals[0]!.status, 'invalid');

    nextOutput = validCrossExpiryOutput({ action: 'close', closeGroupId: 'group99999999', legs: [] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.service.view().proposals[0]!.status, 'invalid');

    // 5) closeGroupId='all' stays active after closing 1st of 2 groups, marks executed after closing last group
    nextOutput = validCrossExpiryOutput({ action: 'close', closeGroupId: 'all', legs: [] });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const closeAll = env.service.view().latest!;
    assert.equal(closeAll.proposal.status, 'active');
    assert.equal(closeAll.proposal.output.closeGroupId, 'all');
    assert.equal(closeAll.live!.executable, true);

    env.service.markCloseExecuted('close-task-1', 'group11111111');
    assert.equal(env.service.notice().pending?.id, closeAll.proposal.id);
    assert.equal(env.service.view().proposals.find(p => p.id === closeAll.proposal.id)!.status, 'active', '仍有剩余组待平，保持 active');

    // Remove group1 after fill, then close group2 -> now executed
    delete env.engine.state().trackedGroups.group11111111;
    env.engine.state().tracked = { groupId: 'group22222222', sizes: { [`${NEAR_PUT}|Sell`]: '0.1' } };
    env.service.markCloseExecuted('close-task-2', 'group22222222');
    assert.equal(env.service.view().proposals.find(p => p.id === closeAll.proposal.id)!.status, 'executed');

    // 6) If final close task of closeGroupId='all' ends unfilled, reopenUnfilled restores proposal to active
    env.service.reopenUnfilled('close-task-2');
    assert.equal(env.service.view().proposals.find(p => p.id === closeAll.proposal.id)!.status, 'active');

    // An unrelated manual exit on the same group must not consume an expired proposal.
    for (let i = 1; i <= 5; i++) {
      env.aiStore.saveProposal({ ...closeAll.proposal, id: String(i).padStart(16, 'e'), status: 'invalid', createdAt: closeAll.proposal.createdAt + i });
    }
    env.advance(closeAll.proposal.expiresAt - env.now());
    assert.equal(env.service.view().proposals[5]!.id, closeAll.proposal.id);
    assert.equal(env.service.notice().pending, null);
    const memory = env.aiStore.loadMemory();
    env.service.markCloseExecuted('manual-after-expiry', 'group22222222');
    assert.equal(env.aiStore.getProposal(closeAll.proposal.id)!.taskId, null, '到期后手动平仓不再归给旧提案');
    assert.deepEqual(env.aiStore.loadMemory(), memory);
  } finally {
    await env.dispose();
  }
});

test('多组上下文构建按合约+方向匹配交易所持仓，不串用反向腿浮盈', async () => {
  let capturedPrompt = '';
  const env = makeEnv(async req => {
    capturedPrompt = req.prompt;
    return { ok: true, output: validCrossExpiryOutput({ action: 'hold', legs: [] }), durationMs: 20 };
  }, { manualCooldownMs: 0 });
  try {
    await env.market.refresh();
    env.engine.state().trackedGroups = {
      group11111111: { [`${NEAR_CALL}|Sell`]: '0.1' },
    };
    env.engine.state().tracked = {
      groupId: 'group11111111',
      sizes: { [`${NEAR_CALL}|Sell`]: '0.1' },
    };

    // Exchange only holds opposite side (Buy) on the same symbol -> tracked Sell leg must NOT inherit Buy's unrealisedPnl
    env.fake.positions.set(`${NEAR_CALL}|Buy`, { symbol: NEAR_CALL, side: 'Buy', size: 0.1 });
    await env.engine.reconcileOnce();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.ok(capturedPrompt.includes(`Sell 0.1 ${NEAR_CALL}`), 'prompt 应包含跟踪腿');
    assert.ok(!capturedPrompt.includes(`Sell 0.1 ${NEAR_CALL}(浮盈`), '反向交易所持仓不得串入跟踪腿浮盈');

    // Once matching side (Sell) exists on exchange, unrealisedPnl attaches normally
    env.fake.positions.delete(`${NEAR_CALL}|Buy`);
    env.fake.positions.set(`${NEAR_CALL}|Sell`, { symbol: NEAR_CALL, side: 'Sell', size: 0.1 });
    await env.engine.reconcileOnce();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.ok(capturedPrompt.includes(`Sell 0.1 ${NEAR_CALL}(浮盈 0)`), '同向交易所持仓应正常匹配浮盈');
  } finally {
    await env.dispose();
  }
});

test('AI 实时判定和账户共用一次快照，导航只读跟踪组且保持与提案页相同的历史窗口', async () => {
  const env = makeEnv(async () => ({ ok: true, output: validCrossExpiryOutput(), durationMs: 20 }));
  try {
    await env.market.refresh();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    const original = env.engine.aiStateView;
    let reads = 0;
    env.engine.stateView = () => assert.fail('AI 不应构建委托与任务历史');
    env.engine.aiStateView = snapshot => { reads++; return original(snapshot); };
    const view = env.service.view();
    const proposal = view.latest!.proposal;
    assert.equal(view.latest!.live?.executable, true);
    assert.equal(reads, 1);
    for (let i = 1; i <= 20; i++) {
      env.aiStore.saveProposal({ ...proposal, id: String(i).padStart(16, 'a'), status: 'invalid', createdAt: proposal.createdAt + i });
      assert.equal(env.service.notice().pending?.id ?? null, i < 20 ? proposal.id : null);
    }
    assert.equal(reads, 1, '提醒不读账户和执行历史');
    assert.equal(env.service.view().latest?.proposal.status, 'invalid');
  } finally { await env.dispose(); }
});

test('导航提示：只有与当前跟踪持仓不同的有效开仓、平仓提案才提示，持有、观望、已持有的结构与过期提案不提示', async () => {
  const NEAR_PUT = symbolOf(96_000, 'P', '15NOV26');
  const FAR_PUT = symbolOf(92_000, 'P', '22NOV26');
  let nextOutput: Record<string, unknown> = validCrossExpiryOutput();
  const env = makeEnv(async () => ({ ok: true, output: nextOutput, durationMs: 20 }), { manualCooldownMs: 0 });
  const analyse = async (output: Record<string, unknown>) => {
    nextOutput = output;
    env.service.refresh();
    await until(() => env.service.view().running === null);
    return env.service.view().latest!.proposal;
  };
  try {
    await env.market.refresh();
    assert.deepEqual(env.service.notice(), { pending: null });

    const opening = await analyse(validCrossExpiryOutput());
    assert.equal(opening.status, 'active');
    assert.deepEqual(env.service.notice(), { pending: { id: opening.id, action: 'open', title: opening.output.title, strategyLabel: opening.output.strategyLabel, createdAt: opening.createdAt, expiresAt: opening.expiresAt, now: env.now() } });

    // The same legs on the same sides are now tracked: the proposal no longer differs from the holdings.
    const sizes = { [`${NEAR_CALL}|Sell`]: '0.1', [`${FAR_CALL}|Buy`]: '0.1' };
    env.engine.state().trackedGroups = { group11111111: sizes };
    env.engine.state().tracked = { groupId: 'group11111111', sizes };
    assert.deepEqual(env.service.notice(), { pending: null });

    const closing = await analyse(validCrossExpiryOutput({ action: 'close', closeGroupId: 'group11111111', title: '止盈平仓', legs: [] }));
    assert.equal(closing.status, 'active');
    assert.equal(env.service.notice().pending?.action, 'close');
    assert.equal(env.service.notice().pending?.id, closing.id);
    // The group it names is no longer tracked (another one is): nothing to remind about, as the live check would refuse it.
    env.engine.state().trackedGroups = { group22222222: sizes };
    env.engine.state().tracked = { groupId: 'group22222222', sizes };
    assert.deepEqual(env.service.notice(), { pending: null });
    env.engine.state().trackedGroups = { group11111111: sizes };
    env.engine.state().tracked = { groupId: 'group11111111', sizes };

    await analyse(validCrossExpiryOutput({ action: 'hold', legs: [] }));
    assert.deepEqual(env.service.notice(), { pending: null });

    const added = await analyse(validCrossExpiryOutput({ title: '新增看跌对角组合', legs: [
      { symbol: NEAR_PUT, side: 'Sell', qty: '0.1', rationale: '卖近月 Put' },
      { symbol: FAR_PUT, side: 'Buy', qty: '0.1', rationale: '买远月 Put 保护' },
    ] }));
    assert.equal(added.status, 'active');
    assert.equal(env.service.notice().pending?.id, added.id);
    env.advance(added.expiresAt - env.now());
    assert.deepEqual(env.service.notice(), { pending: null });
  } finally {
    await env.dispose();
  }
});

test('飞书提案通知去重策略名并截断超长标题，同时保持路由前缀不变', async () => {
  const NEAR_PUT = symbolOf(96_000, 'P', '15NOV26');
  let nextOutput: Record<string, unknown> = validCrossExpiryOutput({
    strategyLabel: '跨期看涨对角',
    title: '跨期看涨对角：卖近买远收衰减',
  });
  const env = makeEnv(async () => ({ ok: true, output: nextOutput, durationMs: 15 }), { manualCooldownMs: 0 });
  try {
    await env.market.refresh();
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.notices.length, 1);
    assert.match(env.notices[0]!, /^期权 AI 提案：建议开仓（跨期看涨对角：卖近买远收衰减｜/);
    assert.ok(!env.notices[0]!.includes('跨期看涨对角 · 跨期看涨对角'), '标题已包含策略名时不应重复拼接');

    nextOutput = validCrossExpiryOutput({
      strategyLabel: '单腿买看跌',
      title: '这是一个故意超过四十八个汉字上限的超长提案标题用来验证飞书提醒不会输出长段落拖沓文案影响手机扫读体验',
      legs: [{ symbol: NEAR_PUT, side: 'Buy', qty: '0.1', rationale: '买看跌' }],
    });
    env.service.refresh();
    await until(() => env.service.view().running === null);
    assert.equal(env.notices.length, 2);
    assert.match(env.notices[1]!, /^期权 AI 提案：建议开仓（单腿买看跌 · .{47}…｜买 0\.1 /);
  } finally {
    await env.dispose();
  }
});
