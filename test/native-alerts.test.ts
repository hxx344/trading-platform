import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { observeRule } from '../src/native-spread/alerts.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { createNotifier, describeEvent } from '../src/service/feishu.ts';
import { readExecutorEventRows } from '../src/service/alerts-assembly.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { bindAccounts, createHarness, SESSION } from './harness.ts';

const pair = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit' } as const;
const secret = 'PRIVATE_RESPONSE_MUST_NOT_LEAK';
const injectFailure = `CREATE TEMP TRIGGER no_alert BEFORE INSERT ON events WHEN NEW.type='native-alert'
  BEGIN SELECT RAISE(ROLLBACK,'alert sink down'); END`;

function fixture(t: TestContext) {
  let failure: Error | null = null;
  let previewFailure: Error | null = null;
  const h = createHarness({
    nativeSpread: (db, hooks) => createNativeRules(db, {
      ...hooks, async books(...args) {
        if (failure) throw failure;
        return hooks.books(...args);
      },
      async preview(...args) {
        if (previewFailure) throw previewFailure;
        return hooks.preview(...args);
      },
    }),
  });
  t.after(() => { h.ex.close(); h.dispose(); });
  bindAccounts(h.ex);
  const events = (after = 0, limit = 100) => readExecutorEventRows(h.store.db, after, limit);
  const alerts = () => events().filter(event => event.type === 'native-alert');
  const kinds = () => alerts().map(event => JSON.parse(event.json).kind);
  const restart = () => { h.ex.close(); h.restart(); assert.ok(h.ex.acquire()); };
  async function start() {
    const plan = await h.ex.nativePreview({
      ...pair, action: 'open', quantity: '0.01', slippageBps: 10,
      automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' },
    }, SESSION);
    h.ex.startNative({ previewId: plan.id, requestId: randomUUID(), confirmLive: true }, SESSION);
  }
  async function adl() {
    h.binance.setPosition(SIM_ACCOUNTS.binance, pair.symbol, 'long', '0.02', '80000');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, pair.symbol, 'short', '0.03', '120000');
    return h.ex.evaluateNativeAdl({ ...pair, triggerSide: 'long', previousLongQuantity: '0.03', longProfitable: true, eventTag: 'ADL' });
  }
  return {
    h, events, alerts, kinds, restart, start, adl,
    fail: (error: Error | null) => { failure = error; },
    failPreview: (error: Error | null) => { previewFailure = error; },
  };
}

test('原生规则只报连续异常受阻，跨重启去重，正常等价差不告警，恢复后可再报', async t => {
  const { h, alerts, start, restart, fail, kinds } = fixture(t);
  await start();
  h.binance.setBook(pair.symbol, { bid: '100000', ask: '100010' });
  h.bybit.setBook(pair.symbol, { bid: '100000', ask: '100010' });
  await h.ex.tickNative();
  h.advance(90_000);
  await h.ex.tickNative();
  assert.deepEqual(kinds(), []);
  fail(new ContractError(409, 'venue_read_failed', secret));
  await h.ex.tickNative();
  h.advance(59_999);
  await h.ex.tickNative();
  assert.deepEqual(kinds(), []);
  restart();
  h.advance(1);
  await h.ex.tickNative();
  restart();
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked']);
  fail(null);
  await h.ex.tickNative();
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked', 'recovered']);
  fail(new ContractError(409, 'l205_conflict', secret));
  await h.ex.tickNative();
  h.advance(60_000);
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked', 'recovered', 'blocked']);
  assert.equal(new Set(alerts().map(row => describeEvent(row)?.onceKey)).size, 3);
  assert.equal(JSON.stringify(alerts()).includes(secret), false);
  assert.equal('alert' in h.ex.nativeState().rules[0]!, false);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  fail(null);
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked', 'recovered', 'blocked'], '价差未达标，没有重新核验共享账户');
  h.bybit.setBook(pair.symbol, { bid: '101100', ask: '101110' });
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'working');
  assert.deepEqual(kinds(), ['blocked', 'recovered', 'blocked', 'recovered']);
});

test('行情受阻已告警后预览再遇账户冲突，重启后不能仅凭恢复行情解除，实际受理后只报一次恢复', async t => {
  const { h, start, restart, fail, failPreview, kinds } = fixture(t);
  await start();
  h.binance.setBook(pair.symbol, { bid: '100000', ask: '100010' });
  h.bybit.setBook(pair.symbol, { bid: '101100', ask: '101110' });
  fail(new ContractError(409, 'quote_stale', '行情过期'));
  await h.ex.tickNative();
  h.advance(60_000);
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked']);
  fail(null);
  failPreview(new ContractError(409, 'l205_conflict', '共享账户冲突'));
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.note, '共享账户冲突');
  assert.deepEqual(kinds(), ['blocked']);
  restart();
  failPreview(null);
  h.bybit.setBook(pair.symbol, { bid: '100000', ask: '100010' });
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0);
  assert.deepEqual(kinds(), ['blocked'], '价差不够，尚未重新核验账户冲突');
  h.bybit.setBook(pair.symbol, { bid: '101100', ask: '101110' });
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'working');
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['blocked', 'recovered']);
});

test('已报告受阻后资金费读取又失败，跨重启仍需资金费核验才能报恢复', async t => {
  const { h, start, restart, kinds } = fixture(t);
  await start();
  function check(cause?: 'funding' | 'book', funding = false) {
    const row = h.store.db.prepare('SELECT json FROM native_spread_rules WHERE ended=0').get()!;
    observeRule(h.store.db, work => work(), JSON.parse(String(row.json)), () => h.clock.now, cause, { funding, preview: false });
  }
  check('book');
  h.advance(60_000);
  check('book');
  check('funding');
  restart();
  check('book');
  check();
  assert.deepEqual(kinds(), ['blocked']);
  check(undefined, true);
  assert.deepEqual(kinds(), ['blocked', 'recovered']);
});

test('通知写入回滚不改变规则待核，重启补报一次，不转发错误原文', async t => {
  const { h, alerts, start, restart, fail, kinds } = fixture(t);
  await start();
  fail(new Error(secret));
  h.store.db.exec(injectFailure);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'review');
  assert.deepEqual(kinds(), []);
  restart();
  await h.ex.tickNative();
  restart();
  await h.ex.tickNative();
  assert.deepEqual(kinds(), ['review']);
  const event = alerts()[0]!;
  assert.equal(describeEvent(event)?.category, 'native-rule-fault');
  assert.ok(!event.json.includes(secret));
  assert.equal(describeEvent({ ...event, json: JSON.stringify({ ...JSON.parse(event.json), symbol: secret }) }), null);
});

test('ADL 同轮完成仍投递启动与结果，通知服务重启按游标补发，同一事件重复读取不再入队', async t => {
  const { h, alerts, events, kinds, adl, restart } = fixture(t);
  const open = () => createNotifier({
    file: join(h.dir, 'notify.sqlite'), feishu: { webhook: 'https://example.invalid', secret: null },
    now: () => h.clock.now, events, latestSeq: () => events().at(-1)?.seq ?? 0,
    fetchImpl: async () => { throw new Error('unexpected network access'); }, log: () => {},
  });
  open().close();
  assert.equal((await adl()).incident?.status, 'completed');
  assert.deepEqual(kinds(), ['start', 'completed']);
  restart();
  await h.ex.refreshNativePortfolio();
  const notifier = open();
  try {
    notifier.poll();
    assert.equal(notifier.pending(), 2);
    const messages = notifier.status().recent.map(item => item.text).reverse();
    assert.match(messages[0]!, /疑似 ADL.*多腿被减，买回空仓.*0.01 BTC/);
    assert.match(messages[1]!, /处理完成.*0.01 BTC/);
    assert.deepEqual(alerts().map(row => describeEvent(row)?.category), ['native-adl-fault', 'native-progress']);
    for (const value of [SIM_ACCOUNTS.binance, SIM_ACCOUNTS.bybit, 'pa1-ad1']) {
      assert.ok(!JSON.stringify([alerts(), messages]).includes(value));
    }
    h.store.db.exec("INSERT INTO events(type,at,json) SELECT type,at,json FROM events WHERE type='native-alert'");
    notifier.poll();
    assert.equal(notifier.pending(), 2);
  } finally { notifier.close(); }
});

test('ADL 丢回执后查无转人工，告警故障不影响原号核对，重启按顺序补发且不重发减仓单', async t => {
  const { h, kinds, adl, restart } = fixture(t);
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  h.bybit.inject({ operation: 'query', mode: 'not-found', times: 3 });
  h.store.db.exec(injectFailure);
  assert.equal((await adl()).incident?.status, 'awaiting_reconcile');
  await h.ex.refreshNativePortfolio();
  const state = await h.ex.refreshNativePortfolio();
  assert.equal(state.adl.incidents[0]?.status, 'manual_review');
  assert.equal('notices' in state.adl.incidents[0]!, false);
  assert.deepEqual(kinds(), []);
  restart();
  await h.ex.refreshNativePortfolio();
  restart();
  await h.ex.refreshNativePortfolio();
  assert.deepEqual(kinds(), ['start', 'reconcile', 'manual_review']);
  assert.equal(h.bybit.calls.query, 3);
  assert.equal(h.bybit.calls.place, 1);
});

test('ADL 重启核清丢失的回执，原单待核只报一次，实成量按原单读取', async t => {
  const { h, kinds, adl, restart } = fixture(t);
  h.bybit.inject({ operation: 'place', mode: 'lost-response' });
  h.bybit.inject({ operation: 'query', mode: 'not-found' });
  assert.equal((await adl()).incident?.status, 'awaiting_reconcile');
  assert.deepEqual(kinds(), ['start', 'reconcile']);
  restart();
  const state = await h.ex.refreshNativePortfolio();
  assert.equal(state.adl.incidents[0]?.reducedQuantity, '0.01');
  assert.deepEqual(kinds(), ['start', 'reconcile', 'completed']);
  assert.equal(h.bybit.calls.place, 1);
});

test('ADL 建立事务回滚时不发通知或委托', async t => {
  const { h, kinds, adl } = fixture(t);
  h.store.db.exec("CREATE TEMP TRIGGER no_incident AFTER INSERT ON native_adl_incidents BEGIN SELECT RAISE(ABORT,'incident failed'); END");
  await assert.rejects(adl(), /incident failed/);
  assert.deepEqual(kinds(), []);
  assert.equal(h.bybit.calls.place, 0);
});
