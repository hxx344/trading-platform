import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createNativeRules } from '../src/native-spread/rules.ts';
import type { NativeRuleHooks } from '../src/native-spread/execution.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { tradeRequestWritePath } from '../src/trade-request.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const base = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 };
const fixed = { ...base, automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1500', rounds: 2 } };
const timed = { ...base, quantity: '0', automation: { timed: {
  spreadPercent: '1', totalQuantity: '0.009', maxQuantity: '0.004', intervalSec: 10, maxLegUsdt: '1500',
} } };
const changes = { openPercent: '0.8', closePercent: '0.1', maxLegUsdt: '1200', quantity: '0.008', slippageBps: 9 };
const cmd = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true });
const current = (h: Harness) => h.ex.nativeState().rules[0]!;
const ref = (h: Harness) => ({ id: current(h).id, revision: current(h).revision });
const stored = (h: Harness) => JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
const pause = (h: Harness, mode = 'all') => h.ex.pauseNative({ mode, rules: [ref(h)], requestId: randomUUID() }, SESSION);
const preview = (h: Harness, input?: unknown) => h.ex.previewNativeControl({ ...ref(h), ...(input ?
  { action: 'edit', changes: input } : { action: 'resume' }) }, SESSION);
const apply = (h: Harness, input?: unknown) => h.ex.confirmNativeControl(cmd(preview(h, input).previewId), SESSION);
const restart = (h: Harness) => { h.ex.close(); assert.ok(h.restart().acquire()); };
async function setup(run: (h: Harness, hooks: NativeRuleHooks) => Promise<void>, ticket: unknown = fixed) {
  let hooks!: NativeRuleHooks;
  const h = createHarness({ nativeSpread(db, execution) {
    hooks = { ...execution, monotonicNow: execution.now, funding: () => ({ identity: 'test-symbols', gapPct: 12 }) };
    return createNativeRules(db, hooks);
  } });
  try {
    bindAccounts(h.ex);
    h.binance.setBook(base.symbol, { bid: '99999', ask: '100000' });
    h.bybit.setBook(base.symbol, { bid: '101000', ask: '101001' });
    const plan = await h.ex.nativePreview(ticket, SESSION);
    h.ex.startNative(cmd(plan.id), SESSION);
    await run(h, hooks);
  } finally { h.ex.close(); h.dispose(); }
}

test('仅主动暂停可改参和继续，预览绑定修订号、会话和时限，原号拒绝与成功可回查，旧版不恢复授权', () => setup(async h => {
  assert.throws(() => preview(h), { code: 'native_revision' });
  const body = { mode: 'all', requestId: randomUUID(), rules: [ref(h)] };
  h.ex.pauseNative(body, SESSION);
  assert.equal(current(h).revision, 1);
  assert.equal(current(h).paused, 'all');
  assert.equal(stored(h).phase, 'review');
  restart(h);
  assert.equal(current(h).paused, 'all');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0);
  await assert.rejects(h.ex.nativePreview(fixed, SESSION), { code: 'native_owned' });
  for (const extra of [{ longVenue: 'okx' }, { rounds: 5 }, { accountKey: 'abc' }, { funding: {} }, { held: '0' }]) {
    assert.throws(() => preview(h, { ...changes, ...extra }), { code: 'unknown_field' });
  }
  assert.throws(() => preview(h, { ...changes, quantity: '0.00000000001' }), { code: 'native_step' });
  const old = cmd(preview(h).previewId);
  h.advance(60_000);
  assert.throws(() => h.ex.confirmNativeControl(old, SESSION), { code: 'preview_invalid' });
  assert.equal(h.ex.nativeTradeRequestStatus('native-rule-control', old.requestId, SESSION).state, 'rejected');
  const edit = cmd(preview(h, changes).previewId), concurrent = cmd(preview(h).previewId);
  assert.throws(() => h.ex.confirmNativeControl(cmd(edit.previewId), 'another-session'), { code: 'preview_invalid' });
  h.ex.confirmNativeControl(edit, SESSION);
  assert.equal(current(h).paused, 'all');
  assert.equal(current(h).revision, 2);
  assert.equal(current(h).ticket.quantity, '0.008');
  assert.equal(current(h).ticket.automation.rounds, 2);
  assert.throws(() => h.ex.confirmNativeControl(concurrent, SESSION), { code: 'native_revision' });
  apply(h);
  restart(h);
  assert.equal(current(h).paused, undefined);
  assert.equal(stored(h).phase, 'review');
  h.ex.pauseNative(body, SESSION);
  assert.equal(current(h).paused, undefined);
  h.ex.confirmNativeControl(edit, SESSION);
  assert.equal(current(h).revision, 3);
  assert.equal(h.ex.nativeTradeRequestStatus('native-pause', body.requestId, SESSION).state, 'accepted');
  assert.equal(h.ex.nativeTradeRequestStatus('native-rule-control', edit.requestId, SESSION).state, 'accepted');
  assert.equal(h.ex.nativeTradeRequestStatus('native-rule-control', edit.requestId, 'another-session').state, 'unknown');
  assert.throws(() => h.ex.pauseNative({ ...body, mode: 'open' }, SESSION), { code: 'request_reused' });
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0, '不使用暂停前或恢复时刻的缓存盘口');
  h.advance(1_000);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'working');
  assert.equal(h.ex.nativeState().jobs[0]!.legs[0].plannedQuantity, '0.008');
}));

for (const failure of [true, false]) test('暂停并继续后丢弃迟到预览' + (failure ? '异常' : '成功'), () => setup(async (h, hooks) => {
  let signal!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { signal = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const original = hooks.preview;
  hooks.preview = async (...args) => {
    const plan = await original(...args);
    signal(); await wait;
    if (failure) throw new Error('旧观察失败');
    return plan;
  };
  const tick = h.ex.tickNative();
  await ready;
  pause(h);
  apply(h);
  release(); await tick;
  assert.equal(current(h).phase, 'waiting');
  assert.equal(current(h).observation, null);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.equal(current(h).revision, 2);
  hooks.preview = original;
  h.advance(1_000);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'working');
}));

test('在途分时暂停后重启继续核对与对冲，已完成量不重算，缩小批量并延长首批等待', () => setup(async h => {
  await h.ex.tickNative();
  const job = current(h).jobId!;
  assert.equal(current(h).phase, 'working');
  await h.ex.tickJobs();
  assert.equal(h.binance.arrived.place, 1);
  pause(h);
  assert.ok(stored(h).stopping);
  assert.equal(stored(h).timedPlan.continuing, undefined);
  assert.throws(() => preview(h), { code: 'native_revision' });
  restart(h);
  assert.equal(current(h).phase, 'working');
  assert.equal(current(h).paused, 'all');
  assert.equal((await settle(h, job)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.bybit.arrived.place, 1);
  assert.equal(current(h).held, '0.004');
  assert.equal(current(h).completed, 1);
  assert.equal(current(h).paused, 'all');
  const fields = { spreadPercent: '0.9', maxQuantity: '0.002', intervalSec: 30, maxLegUsdt: '1300', slippageBps: 12 };
  assert.throws(() => preview(h, { ...fields, totalQuantity: '0.005' }), { code: 'unknown_field' });
  apply(h, fields);
  assert.equal(current(h).ticket.automation.timed?.totalQuantity, '0.009');
  assert.equal(current(h).held, '0.004');
  apply(h);
  h.advance(29_999);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.advance(1);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'working');
  assert.equal(h.ex.nativeState().jobs.find(item => item.id === current(h).jobId)!.legs[0].plannedQuantity, '0.002');
}, timed));

test('批量暂停按所见版本原子生效，保留有仓规则平仓，平完不再开仓', () => setup(async h => {
  await h.ex.tickNative();
  assert.equal((await settle(h, current(h).jobId!)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'holding');
  assert.throws(() => h.ex.pauseNative({ mode: 'open', requestId: randomUUID(), rules: [ref(h), { id: randomUUID(), revision: 0 }] }, SESSION));
  assert.equal(current(h).paused, undefined);
  pause(h, 'open');
  assert.throws(() => preview(h, changes), { code: 'native_revision' });
  h.bybit.setBook(base.symbol, { bid: '99990', ask: '99991' });
  h.advance(5_000);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'working');
  assert.equal(h.ex.nativeState().jobs.find(job => job.id === current(h).jobId)!.action, 'close');
  assert.equal((await settle(h, current(h).jobId!)).status, 'completed');
  await h.ex.tickNative();
  h.bybit.setBook(base.symbol, { bid: '101000', ask: '101001' });
  h.advance(5_000);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'waiting');
  assert.equal(current(h).paused, 'open');
  assert.equal(current(h).completed, 1);
  assert.equal(h.ex.nativeState().jobs.length, 2);
}));

test('原任务异常、暂停后 ADL 或库内恢复标记损坏均不允许按用户暂停继续', async () => {
  for (const cause of ['attention', 'adl', 'invalid']) await setup(async (h, hooks) => {
    if (cause === 'attention') {
      await h.ex.tickNative();
      pause(h);
      hooks.job = () => ({ status: 'attention', action: 'open', legs: [], reason: '待核原单' });
      await h.ex.tickNative();
    } else {
      pause(h);
      const confirm = cmd(preview(h).previewId);
      if (cause === 'adl') {
        hooks.fence(() => createNativeRules(h.store.db, hooks).pauseForAdl(current(h).ticket, '需核仓'));
      } else {
        h.store.db.exec("UPDATE native_spread_rules SET json=json_remove(json,'$.maintenance')");
      }
      assert.throws(() => h.ex.confirmNativeControl(confirm, SESSION), { code: 'native_revision' });
    }
    assert.equal(current(h).phase, 'review');
    assert.equal(current(h).paused, undefined);
    assert.throws(() => pause(h), { code: 'native_revision' });
    assert.throws(() => preview(h), { code: 'native_revision' });
  });
});

test('暂停再继续后任务登记写入失败，整笔受理回滚并转不可继续的待核状态', () => setup(async h => {
  pause(h);
  apply(h);
  h.advance(1_000);
  h.store.db.exec(`CREATE TEMP TRIGGER fail_after_accept BEFORE UPDATE ON native_spread_rules
    WHEN json_extract(NEW.json,'$.phase')='working' AND EXISTS
      (SELECT 1 FROM commands WHERE job_id=json_extract(NEW.json,'$.pending.jobId'))
    BEGIN SELECT RAISE(ABORT,'模拟暂停后登记失败'); END`);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'review');
  assert.match(current(h).note, /模拟暂停后登记失败/);
  assert.equal(current(h).jobId, null);
  for (const table of ['jobs', 'locks', 'operations']) {
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n, 0);
  }
  assert.equal(h.store.db.prepare("SELECT count(*) AS n FROM commands WHERE kind NOT IN ('native-pause','native-rule-control')").get()!.n, 0);
  assert.equal(h.store.db.prepare('SELECT count(*) AS n FROM previews WHERE consumed_job IS NOT NULL').get()!.n, 0);
  restart(h);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'review');
  assert.throws(() => preview(h), { code: 'native_revision' });
  assert.equal(h.ex.nativeState().jobs.length, 0);
}));

test('暂停不授权编辑或继续，规范与回执路由均需高权限', () => {
  for (const end of ['pause', 'rule-preview', 'rule-control']) {
    const path = `/api/native-spread/${end}` as const;
    for (const original of [path, tradeRequestWritePath(path)]) {
      const match = classifyHighRiskWrite('POST', original)!;
      assert.equal(match.category, end === 'pause' ? 'emergency_stop' : 'live_start');
      assert.equal(stepUpScope(match.canonicalPath), end === 'pause' ? 'trade' : 'standard');
    }
  }
});

test('批量暂停后梯度不可追开，编辑不得变造换算依据或把上限压低至已有仓位以下', () => setup(async h => {
  await h.ex.tickNative();
  assert.equal((await settle(h, current(h).jobId!)).status, 'completed');
  await h.ex.tickNative();
  const held = current(h).held;
  assert.notEqual(held, '0');
  const sizing = current(h).ticket.automation.ladder?.sizing;
  pause(h, 'open');
  restart(h);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  pause(h);
  const edit = { maxOrderUsdt: '500', slippageBps: 13, levels: [{ targetUsdt: '1300', openPercent: '0.9', closePercent: '0.1' }] };
  assert.throws(() => preview(h, { ...edit, sizing }), { code: 'unknown_field' });
  assert.throws(() => preview(h, { ...edit, levels: [{ ...edit.levels[0], targetUsdt: '10' }] }), { code: 'native_position' });
  apply(h, edit);
  restart(h);
  assert.equal(current(h).held, held);
  assert.equal(current(h).ticket.automation.maxLegUsdt, '1300');
  assert.deepEqual(current(h).ticket.automation.ladder?.sizing, sizing);
  h.store.db.exec("UPDATE native_spread_rules SET json=json_remove(json,'$.amountLadder')");
  assert.equal(current(h).phase, 'review');
  assert.throws(() => preview(h), { code: 'native_revision' });
}, {
  ...base, quantity: '0', automation: { openPercent: '1', closePercent: '0', maxLegUsdt: '1000', rounds: 2,
    ladder: { minOrderUsdt: '20', maxOrderUsdt: '400', repeat: false, levels: [{ openPercent: '1', closePercent: '0', targetUsdt: '1000' }] } },
}));

test('编辑资金费条件保留规则身份和整点冻结，确认与库写失败不得先改状态', () => setup(async h => {
  pause(h);
  const funding = { openAnnPct: 14, closeAnnPct: 4, exitSpreadCapPercent: '0.3', negativeExitPeriods: 3 };
  assert.throws(() => preview(h, { ...changes, funding: { ...funding, closeAnnPct: 20 } }), { code: 'native_funding' });
  assert.throws(() => preview(h, { ...changes, funding: { ...funding, settlementFreeze: false } }), { code: 'unknown_field' });
  const edit = cmd(preview(h, { ...changes, funding }).previewId);
  h.store.db.exec("CREATE TRIGGER simulated_interruption BEFORE UPDATE ON native_spread_rules BEGIN SELECT RAISE(ABORT,'failed write'); END");
  assert.throws(() => h.ex.confirmNativeControl(edit, SESSION), /failed write/);
  assert.equal(current(h).revision, 1);
  assert.equal(h.ex.nativeTradeRequestStatus('native-rule-control', edit.requestId, SESSION).state, 'unknown');
  h.store.db.exec('DROP TRIGGER simulated_interruption');
  h.ex.confirmNativeControl(edit, SESSION);
  restart(h);
  assert.deepEqual(current(h).ticket.automation.funding, { ...funding, settlementFreeze: true });
  apply(h);
  h.advance(5_000);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.match(current(h).note, /等待开仓资金费差/);
}, { ...fixed, automation: { ...fixed.automation, funding: {
  openAnnPct: 10, closeAnnPct: 2, exitSpreadCapPercent: '0.4', settlementFreeze: true,
} } }));

test('分时挂单暂停和维护后仍按原首腿和方向恢复，停用会作废继续预览', () => setup(async h => {
  pause(h);
  restart(h);
  assert.equal(current(h).ticket.makerLeadSide, 'short');
  assert.equal(current(h).ticket.shortVenue, 'binance');
  assert.equal(stored(h).passiveTimedPlan.resume, undefined);
  apply(h, { spreadPercent: '1.3', maxQuantity: '0.003', intervalSec: 10, maxLegUsdt: '1500', slippageBps: 15 });
  restart(h);
  assert.equal(current(h).ticket.firstLegMaker, true);
  assert.equal(current(h).ticket.makerLeadSide, 'short');
  const resume = cmd(preview(h).previewId);
  h.ex.stopNative(current(h).id);
  assert.throws(() => h.ex.confirmNativeControl(resume, SESSION), { code: 'native_revision' });
  assert.equal(current(h).phase, 'ended');
}, { ...timed, shortVenue: 'binance', longVenue: 'bybit', firstLegMaker: true, makerLeadSide: 'short' }));
