import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createNativeRules } from '../src/native-spread/rules.ts';
import type { NativeRuleHooks } from '../src/native-spread/execution.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { tradeRequestWritePath } from '../src/trade-request.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const base = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 };
const fixed = { ...base, automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1500', rounds: 2 } };
const timed = { ...base, quantity: '0', automation: { timed: {
  spreadPercent: '1', totalQuantity: '0.009', maxQuantity: '0.004', intervalSec: 10, maxLegUsdt: '1500',
} } };
const maker = { ...timed, firstLegMaker: true, makerLeadSide: 'long' };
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
  const renewedRevision = current(h).revision;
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
  assert.equal(current(h).revision, renewedRevision + 1);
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
  assert.equal(current(h).revision, renewedRevision + 2);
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

for (const when of ['accepted', 'checking', 'signing', 'restart'] as const) {
  test(`暂停拦截已受理的开仓首腿且不误转待核 · ${when}`, () => setup(async h => {
    await h.ex.tickNative();
    const id = current(h).jobId!;
    assert.equal(h.ex.jobView(id).status, 'accepted');
    if (when === 'checking') {
      const read = h.binance.account.bind(h.binance);
      h.binance.account = async (...args) => {
        const snapshot = await read(...args);
        h.binance.account = read;
        pause(h);
        return snapshot;
      };
    } else if (when === 'signing') {
      const place = h.binance.place.bind(h.binance);
      h.binance.place = async (...args) => {
        pause(h);
        return place(...args);
      };
    } else pause(h, when === 'restart' ? 'open' : 'all');
    if (when === 'restart') restart(h);
    await h.ex.tickJobs();
    const job = h.ex.jobView(id);
    assert.equal(job.nativeRulePaused, true);
    assert.equal(job.stopRequested, false);
    assert.equal(job.holdNewSends, true);
    if (when === 'signing') assert.equal(job.legs[0]!.operation?.state, 'not-sent');
    else assert.equal(job.legs[0]!.operation, null);
    assert.equal((await settle(h, id)).endCode, 'native_pre_send');
    await h.ex.tickNative();
    assert.equal(current(h).phase, 'waiting');
    assert.equal(current(h).paused, when === 'restart' ? 'open' : 'all');
    assert.equal(current(h).held, '0');
    assert.equal(current(h).completed, 0);
    assert.equal(h.binance.arrived.place + h.bybit.arrived.place, 0);
    assert.match(current(h).note, /暂停/);
    assert.ok(preview(h));
  }));
}

test('首腿回报丢失期间暂停不能当作未发出，重启后按原号核清并仅对冲一次', () => setup(async h => {
  await h.ex.tickNative();
  const id = current(h).jobId!;
  h.binance.inject({ operation: 'place', mode: 'lost-response' });
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).legs[0]!.operation?.state, 'unknown');
  pause(h);
  restart(h);
  await h.ex.tickNative();
  assert.throws(() => preview(h), { code: 'native_revision' });
  assert.equal((await settle(h, id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(current(h).held, '0.01');
  assert.equal(current(h).paused, 'all');
  assert.equal(h.binance.arrived.place, 1);
  assert.equal(h.bybit.arrived.place, 1);
}));

for (const takeover of [false, true]) test(`挂单暂停后撤单期间迟到成交，只对冲相对已成量的增量，不追挂 · ${takeover ? '重启' : '当前进程'}`, () => setup(async h => {
  await h.ex.tickNative();
  const id = current(h).jobId!;
  await h.ex.tickJobs();
  const lead = [...h.binance.orders.values()][0]!.request;
  assert.equal(lead.timeInForce, 'gtx');
  h.binance.fillResting(lead.clientOrderId, '0.002');
  h.advance(1_000);
  await h.ex.tickJobs();
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, base.symbol, 'short'), '0.002');
  const cancel = h.binance.cancel.bind(h.binance);
  h.binance.cancel = async (...args) => {
    h.binance.fillResting(lead.clientOrderId, '0.001');
    return cancel(...args);
  };
  pause(h, 'open');
  if (takeover) restart(h);
  assert.throws(() => preview(h), { code: 'native_revision' });
  const job = await settle(h, id);
  assert.equal(job.status, 'completed', job.reason ?? '');
  assert.equal(job.stopRequested, false);
  assert.equal(h.binance.arrived.cancel, 1);
  assert.equal(h.binance.arrived.place, 1);
  assert.deepEqual([...h.bybit.orders.values()].map(order => order.request.quantity), ['0.002', '0.001']);
  await h.ex.tickNative();
  h.advance(30_000);
  await h.ex.tickNative();
  assert.equal(current(h).held, '0.003');
  assert.equal(current(h).paused, 'open');
  assert.equal(h.ex.nativeState().jobs.length, 1);
}, maker));

test('仅暂停开仓不拦截已受理的双腿平仓', () => setup(async h => {
  await h.ex.tickNative();
  assert.equal((await settle(h, current(h).jobId!)).status, 'completed');
  await h.ex.tickNative();
  h.bybit.setBook(base.symbol, { bid: '99990', ask: '99991' });
  h.advance(5_000);
  await h.ex.tickNative();
  const id = current(h).jobId!;
  const before = h.ex.jobView(id);
  assert.equal(before.action, 'close');
  assert.equal(before.status, 'accepted');
  pause(h, 'open');
  assert.deepEqual(h.ex.jobView(id), before);
  assert.equal((await settle(h, id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(current(h).held, '0');
  assert.equal(current(h).paused, 'open');
  assert.equal(current(h).completed, 1);
}));

test('两笔已受理开仓同事务暂停，任一规则写失败回滚任务、暂停事件和请求号', () => setup(async h => {
  for (const venue of [h.binance, h.bybit]) {
    const symbol = 'ETHUSDT';
    venue.listInstrument({ ...venue.instruments.get(base.symbol)!, symbol }, venue === h.binance ?
      { bid: '9999', ask: '10000' } : { bid: '10100', ask: '10101' });
    venue.setPositionMode(venue === h.binance ? SIM_ACCOUNTS.binance : SIM_ACCOUNTS.bybit, symbol, 'one-way');
  }
  const plan = await h.ex.nativePreview({ ...fixed, symbol: 'ETHUSDT' }, SESSION);
  h.ex.startNative(cmd(plan.id), SESSION);
  await h.ex.tickNative();
  const before = h.ex.nativeState();
  assert.deepEqual(before.jobs.map(j => j.status), ['accepted', 'accepted']);
  const body = { mode: 'open', requestId: randomUUID(), rules: before.rules.map(({ id, revision }) => ({ id, revision })) };
  h.store.db.exec(`CREATE TEMP TRIGGER fail_second_pause BEFORE UPDATE ON native_spread_rules
    WHEN json_extract(NEW.json,'$.ticket.symbol')='ETHUSDT'
    BEGIN SELECT RAISE(ABORT,'模拟第二条规则暂停失败'); END`);
  assert.throws(() => h.ex.pauseNative(body, SESSION), /第二条规则暂停失败/);
  assert.deepEqual(h.ex.nativeState().jobs, before.jobs);
  assert.deepEqual(h.ex.nativeState().rules, before.rules);
  assert.equal(h.ex.nativeTradeRequestStatus('native-pause', body.requestId, SESSION).state, 'unknown');
  h.store.db.exec('DROP TRIGGER fail_second_pause');
  h.ex.pauseNative(body, SESSION);
  assert.ok(h.ex.nativeState().jobs.every(job => job.holdNewSends && job.nativeRulePaused));
  await h.ex.tickJobs();
  assert.equal(h.binance.arrived.place + h.bybit.arrived.place, 0);
}));

test('核对原任务身份和方向，拒绝暂停错单且不触碰已结清任务', () => setup(async h => {
  await h.ex.tickNative();
  const id = current(h).jobId!;
  h.store.db.exec("UPDATE native_spread_rules SET json=json_set(json,'$.pending.action','close')");
  assert.throws(() => pause(h, 'open'), { code: 'native_binding' });
  assert.equal(h.ex.jobView(id).holdNewSends, false);
  h.store.db.exec("UPDATE native_spread_rules SET json=json_set(json,'$.pending.action','open')");
  const final = await settle(h, id);
  assert.equal(final.status, 'completed');
  pause(h);
  assert.deepEqual(h.ex.jobView(id), final);
  await h.ex.tickNative();
  assert.equal(current(h).phase, 'holding');
  assert.equal(current(h).paused, 'all');
}));

test('GTX 零成交规则由等待到暂停再继续，任务卡状态与当前规则同步', () => setup(async h => {
  await h.ex.tickNative();
  const id = current(h).jobId!;
  h.bybit.setBook(base.symbol, { bid: '99990', ask: '99991' });
  const final = await settle(h, id);
  assert.equal(final.status, 'failed');
  assert.equal(final.nativeLead?.tif, 'gtx');
  await h.ex.tickNative();
  const waiting = () => {
    const job = h.ex.nativeState().jobs[0]!;
    return 'ruleWaiting' in job && job.ruleWaiting;
  };
  assert.equal(waiting(), true);
  pause(h, 'open');
  assert.equal(waiting(), false);
  pause(h);
  assert.equal(waiting(), false);
  apply(h);
  assert.equal(waiting(), true);
}, maker));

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

test('暂停、规则预览与控制走统一高危二次校验且规范与回执路由一致', () => {
  for (const end of ['pause', 'rule-preview', 'rule-control']) {
    const path = `/api/native-spread/${end}` as const;
    for (const original of [path, tradeRequestWritePath(path)]) {
      const match = classifyHighRiskWrite('POST', original)!;
      assert.equal(match.category, end === 'pause' ? 'emergency_stop' : 'live_start');
      assert.equal(stepUpScope(match.canonicalPath), 'trade');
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

for (const funding of [undefined, { openAnnPct: 10, closeAnnPct: 2, exitSpreadCapPercent: '0.4', settlementFreeze: true }]) {
  test('自选挂单方经暂停、改参和重启后不变，持续触发与资金费条件保留 · ' + (funding ? '资金费' : '普通'), () => setup(async h => {
    pause(h);
    restart(h);
    assert.equal(stored(h).selectedMaker.side, 'long');
    assert.equal(current(h).paused, 'all');
    apply(h, { ...changes, ...(funding ? { funding: { openAnnPct: 14, closeAnnPct: 4, exitSpreadCapPercent: '0.3' } } : {}) });
    restart(h);
    apply(h);
    restart(h);
    const { ticket, phase } = current(h);
    assert.deepEqual([phase, ticket.firstLegMaker, ticket.makerLeadSide, ticket.automation.openStrategy],
      ['waiting', true, 'long', 'sustained-30s']);
    assert.equal(ticket.automation.funding?.openAnnPct, funding ? 14 : undefined);
    assert.equal(ticket.automation.funding?.settlementFreeze, funding ? true : undefined);
  }, { ...fixed, firstLegMaker: true, makerLeadSide: 'long', automation: { ...fixed.automation, openStrategy: 'sustained-30s', funding } }));
}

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
