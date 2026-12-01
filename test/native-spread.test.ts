import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { meetsThreshold, type NativeTicket } from '../src/native-spread/model.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createBybitConnector } from '../src/live/bybit.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import * as bn from './live-fake-binance.ts';
import * as by from './live-fake-bybit.ts';
import * as ok from './live-fake-okx.ts';

const manual: NativeTicket = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 };
const auto = { ...manual, automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } };
const confirm = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
async function fixture(run: (h: Harness) => Promise<void>) {
  const h = createHarness({ nativeSpread: true });
  try { bindAccounts(h.ex); await run(h); } finally { h.ex.close(); h.dispose(); }
}

test('原生手动开平仓按实际币量配平，幂等确认与旧市场隔离', () => fixture(async h => {
  const hedge = h.bybit.instruments.get(manual.symbol)!;
  hedge.contractSize = '0.01'; hedge.quantityStep = '1'; hedge.minQuantity = '1';
  await assert.rejects(h.ex.nativePreview({ ...manual, quantity: '0.001' }, SESSION), /数量步长/);
  await assert.rejects(h.ex.nativePreview({ ...manual, shortVenue: 'binance' }, SESSION), /不同/);
  await assert.rejects(h.ex.preview({ market: 'native', preset: 'cross-exchange', legs: [], action: 'open', timeoutMs: 60000 }, SESSION));
  const plan = await h.ex.nativePreview(manual, SESSION);
  assert.deepEqual(plan.legs.map(leg => leg.quantity), ['0.01', '1']);
  assert.ok(plan.legs.every(leg => !('accountKey' in leg) && leg.accountId.startsWith('***')));
  const cmd = confirm(plan.id), id = h.ex.confirm(cmd, SESSION).job.id;
  assert.equal(h.ex.confirm(cmd, SESSION).job.id, id);
  assert.equal((await settle(h, id)).status, 'completed');
  assert.equal(h.ex.recentJobs(20, 'oil').length, 0);
  const closing = await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION);
  assert.deepEqual(closing.legs.map(leg => [leg.orderSide, leg.reduceOnly]), [['sell', true], ['buy', true]]);
  assert.equal((await settle(h, h.ex.confirm(confirm(closing.id), SESSION).job.id)).market, 'native');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '0');
}));

test('原生首腿部分成交小于对冲步长时保留合约锁并报告基础币残差', () => fixture(async h => {
  h.bybit.instruments.get(manual.symbol)!.quantityStep = '0.01';
  const plan = await h.ex.nativePreview(manual, SESSION);
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.001' });
  const job = await settle(h, h.ex.confirm(confirm(plan.id), SESSION).job.id);
  assert.equal(job.status, 'attention'); assert.equal(job.locked, true);
  assert.match(job.reason!, /0\.001 BTC/); assert.equal(h.bybit.arrived.place, 0);
}));

test('自动规则在可成交边界触发；持仓重启仍归同一规则，只平实际成交的数量', () => fixture(async h => {
  const oldManual = await h.ex.nativePreview(manual, SESSION);
  const setup = await h.ex.nativePreview(auto, SESSION);
  assert.throws(() => h.ex.confirm(confirm(setup.id), SESSION), /自动规则/);
  const start = confirm(setup.id);
  assert.throws(() => h.ex.startNative(start, 'unrelated-session'), /不属于/);
  assert.equal(h.ex.startNative(start, SESSION).duplicate, false);
  assert.equal(h.ex.startNative(start, SESSION).duplicate, true);
  assert.throws(() => h.ex.confirm(confirm(oldManual.id), SESSION), /占用/);
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99993' }); // just below the 1% opening threshold
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 0);
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  await Promise.all([h.ex.tickNative(), h.ex.tickNative()]);
  const opening = h.ex.nativeState().jobs[0]!;
  assert.equal(opening.action, 'open');
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
  assert.equal((await settle(h, opening.id)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.held, '0.006');
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'holding');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative();
  const close = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
  assert.equal(close.legs[0]?.plannedQuantity, '0.006');
  assert.equal((await settle(h, close.id)).status, 'completed');
  await h.ex.tickNative(); await h.ex.tickNative();
  const state = h.ex.nativeState();
  assert.equal(state.rules[0]?.phase, 'ended'); assert.equal(state.rules[0]?.completed, 1);
  assert.equal(state.rules[0]?.held, '0'); assert.equal(state.jobs.length, 2);
}));

test('自动触发核对行情、持仓与持久化受理编号，重启后不重复开仓', () => fixture(async h => {
  await assert.rejects(h.ex.nativePreview({ ...auto, automation: { ...auto.automation, maxLegUsdt: '5' } }, SESSION), /名义额/);
  const start = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  h.ex.startNative(start, SESSION);
  h.bybit.setBook(manual.symbol, { ageMs: 30_000 });
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().jobs.length, 0);
  h.bybit.setBook(manual.symbol, { ageMs: 0 });
  await h.ex.tickNative();
  const open = h.ex.nativeState().jobs[0]!;
  await settle(h, open.id);
  // The exchange has settled but the rule has not seen the fill yet. Its job ID was committed with the job.
  assert.equal(h.ex.nativeState().rules[0]!.jobId, open.id);
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire()); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.held, '0.01');
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0.02');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'review');
  assert.match(h.ex.nativeState().rules[0]!.note, /规则持有/);
  assert.equal(h.ex.nativeState().jobs.length, 1); assert.equal(h.bybit.arrived.place, 1);
  assert.equal(h.ex.stopNative(start.previewId).phase, 'ended');
  assert.equal(h.ex.stopNative(start.previewId).phase, 'ended');
}));

test('确认结果查询只返回本会话的原生预览、规则和任务，查询本身不下单', () => fixture(async h => {
  const cmd = confirm((await h.ex.nativePreview(manual, SESSION)).id);
  const query = { kind: 'manual', requestId: cmd.requestId, previewId: cmd.previewId };
  assert.equal(h.ex.nativeRequestStatus(query, SESSION).state, 'available');
  assert.equal(h.ex.nativeRequestStatus(query, 'another-session').state, 'unknown');
  assert.equal(h.ex.nativeRequestStatus({ ...query, kind: 'auto' }, SESSION).state, 'unknown');
  assert.equal(h.ex.nativeState().jobs.length, 0);
  const job = h.ex.confirm(cmd, SESSION).job;
  assert.deepEqual(h.ex.nativeRequestStatus(query, SESSION), { state: 'accepted', id: job.id });
  assert.equal(h.ex.nativeRequestStatus(query, 'another-session').state, 'unknown');
  await settle(h, job.id);
  const close = confirm((await h.ex.nativePreview({ ...manual, action: 'close' }, SESSION)).id);
  const closing = h.ex.confirm(close, SESSION); await settle(h, closing.job.id);
  const setup = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  const setupQuery = { kind: 'auto', previewId: setup.previewId, requestId: setup.requestId };
  h.ex.startNative(setup, SESSION); h.ex.stopNative(setup.previewId);
  assert.deepEqual(h.ex.nativeRequestStatus(setupQuery, SESSION), { state: 'accepted', id: setup.previewId });
  assert.equal(h.ex.nativeRequestStatus(setupQuery, 'another-session').state, 'unknown');
  const pending = await h.ex.nativePreview(manual, SESSION);
  h.advance(Math.max(1, pending.expiresAt - h.clock.now + 1));
  assert.equal(h.ex.nativeRequestStatus({ ...query, requestId: randomUUID(), previewId: pending.id }, SESSION).state, 'expired');
}));

test('规则与任务同库受理，规则进度写入失败回滚任务、锁、命令和预览消费', () => fixture(async h => {
  const id = (await h.ex.nativePreview(auto, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION);
  h.store.db.exec(`CREATE TEMP TRIGGER reject_progress BEFORE UPDATE ON native_spread_rules
    WHEN json_extract(NEW.json,'$.phase')='working' BEGIN SELECT RAISE(ABORT,'模拟进度写入失败'); END;`);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'review');
  assert.deepEqual(h.ex.nativeState().jobs, []);
  for (const table of ['locks', 'commands', 'operations']) {
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()!.n, 0);
  }
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM previews WHERE consumed_job IS NOT NULL').get()!.n, 0);
  assert.equal(h.binance.arrived.place + h.bybit.arrived.place, 0);
}));

test('只还原过时的独立规则文件不恢复轮数，主账本保留原启动结果和完整开平', () => fixture(async h => {
  const cmd = confirm((await h.ex.nativePreview(auto, SESSION)).id);
  h.ex.startNative(cmd, SESSION);
  const waiting = h.store.db.prepare('SELECT * FROM native_spread_rules WHERE id=?').get(cmd.previewId)!;
  await h.ex.tickNative(); await settle(h, h.ex.nativeState().jobs[0]!.id); await h.ex.tickNative();
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); await settle(h, h.ex.nativeState().jobs.find(j => j.action === 'close')!.id); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]!.completed, 1);
  h.ex.close();
  const stale = new DatabaseSync(join(h.dir, 'native-spread.sqlite'));
  stale.exec('CREATE TABLE rules(id TEXT, request TEXT, session TEXT, ended INTEGER, json TEXT)');
  stale.prepare('INSERT INTO rules VALUES(?,?,?,?,?)').run(waiting.id!, waiting.request!, waiting.session!, waiting.ended!, waiting.json!);
  stale.close();
  h.restart(); assert.ok(h.ex.acquire());
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' }); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 2);
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
  assert.deepEqual(h.ex.nativeRequestStatus({ kind: 'auto', previewId: cmd.previewId, requestId: cmd.requestId }, SESSION), { state: 'accepted', id: cmd.previewId });
}));

test('首腿发送前按最新盘口拒绝超预算，零成交仍等下一次机会，平仓未成交时可安全停止', () => fixture(async h => {
  const spec = { ...auto, automation: { ...auto.automation, maxLegUsdt: '1000' } };
  const id = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
  const first = h.ex.nativeState().jobs[0]!;
  h.bybit.setBook(manual.symbol, { bid: '101000', ask: '101001' });
  assert.equal((await settle(h, first.id)).endCode, 'native_budget');
  assert.equal(h.binance.arrived.place, 0); assert.equal(h.bybit.arrived.place, 0);
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().rules[0]?.phase, 'waiting');
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  await h.ex.tickNative(); const open = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  await settle(h, open.id); await h.ex.tickNative();
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); const close = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012.01' });
  assert.equal((await settle(h, close.id)).endCode, 'price_moved');
  await h.ex.tickNative(); assert.equal(h.ex.nativeState().rules[0]?.phase, 'holding');
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await h.ex.tickNative(); const again = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0' });
  assert.equal(h.ex.stopNative(id).stopping, true);
  assert.equal((await settle(h, again.id)).endCode, 'lead_unfilled');
  await h.ex.tickNative(); const rule = h.ex.nativeState().rules[0]!;
  assert.equal(rule.phase, 'ended'); assert.equal(rule.positionVerified, false); assert.equal(rule.held, '0.01'); assert.equal(rule.completed, 0);
}));

test('对冲未成交、账本缺失均保留人工核对原因与任务编号，允许停止后的手动交接', async () => {
  for (const missing of [false, true]) await fixture(async h => {
    const id = (await h.ex.nativePreview(auto, SESSION)).id;
    h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
    const job = h.ex.nativeState().jobs[0]!;
    let expected = job.id;
    if (missing) {
      expected = randomUUID();
      h.store.db.prepare("UPDATE native_spread_rules SET json=json_set(json,'$.pending.jobId',?,'$.lastJob',?)").run(expected, expected);
    } else {
      h.bybit.inject({ operation: 'place', mode: 'reject', times: 10 });
      assert.equal((await settle(h, job.id)).status, 'attention');
      assert.equal(h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), '0.01');
      assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short'), '0');
    }
    await h.ex.tickNative(); const reviewing = h.ex.nativeState().rules[0]!;
    assert.equal(reviewing.phase, 'review'); assert.equal(reviewing.positionVerified, false);
    assert.equal(reviewing.jobId, expected);
    const stopped = h.ex.stopNative(id);
    assert.equal(stopped.phase, 'ended'); assert.equal(stopped.positionVerified, false);
    assert.ok(stopped.note.includes(reviewing.note)); assert.equal(stopped.jobId, expected);
  });
});

test('停止持仓中规则时把账面数量与两所现场区分', () => fixture(async h => {
  const id = (await h.ex.nativePreview(auto, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION); await h.ex.tickNative();
  await settle(h, h.ex.nativeState().jobs[0]!.id); await h.ex.tickNative();
  h.binance.setPosition(SIM_ACCOUNTS.binance, manual.symbol, 'long', '0');
  const stopped = h.ex.stopNative(id);
  assert.equal(stopped.phase, 'ended'); assert.equal(stopped.held, '0.01');
  assert.equal(stopped.positionVerified, false); assert.match(stopped.note, /两家交易所核对/);
}));

test('首腿成交后的对冲允许兼容目录更新，合约面值变化则保留敞口待核对', async () => {
  for (const sizeChanged of [false, true]) await fixture(async h => {
    const id = h.ex.confirm(confirm((await h.ex.nativePreview(manual, SESSION)).id), SESSION).job.id;
    await h.ex.tickJobs();
    assert.equal(h.binance.arrived.place, 1); assert.equal(h.bybit.arrived.place, 0);
    const instrument = h.bybit.instruments.get(manual.symbol)!;
    instrument.catalogVersion = 'v2'; instrument.tickSize = '0.001';
    h.bybit.setBook(manual.symbol, { ageMs: 30_000 }); // A tick-only revision does not require a taker quote for risk reduction.
    if (sizeChanged) instrument.contractSize = '10';
    const job = await settle(h, id);
    assert.equal(job.status, sizeChanged ? 'attention' : 'completed');
    assert.equal(h.bybit.arrived.place, sizeChanged ? 0 : 1);
  });
});

test('规则达到指定轮数即结束，停止与规则二次预览交错时不接受新任务', () => fixture(async h => {
  const spec = { ...auto, automation: { ...auto.automation, rounds: 2 } };
  const id = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(id), SESSION);
  for (let i = 0; i < 2; i++) {
    for (const action of ['open', 'close'] as const) {
      h.bybit.setBook(manual.symbol, action === 'open' ? { bid: '99992', ask: '99993' } : { bid: '99010', ask: '99012' });
      await h.ex.tickNative();
      const job = h.ex.nativeState().jobs.find(job => job.status === 'accepted')!;
      assert.equal(job.action, action);
      await settle(h, job.id); await h.ex.tickNative();
    }
  }
  const done = h.ex.nativeState().rules[0]!;
  assert.equal(done.completed, 2); assert.equal(done.phase, 'ended'); assert.equal(done.held, '0');
  h.bybit.setBook(manual.symbol, { bid: '99992', ask: '99993' });
  const next = (await h.ex.nativePreview(spec, SESSION)).id;
  h.ex.startNative(confirm(next), SESSION);
  const original = h.binance.quote.bind(h.binance);
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  h.binance.quote = async (...args) => {
    if (++calls === 2) { entered(); await resume; }
    return original(...args);
  };
  const tick = h.ex.tickNative();
  await started;
  assert.equal(h.ex.stopNative(next).phase, 'ended'); release();
  await tick;
  assert.equal(h.ex.nativeState().jobs.length, 4);
}));

test('开平阈值用盘口两侧和精确十进制，等号触发', () => {
  const books = [{ bid: '100', ask: '101' }, { bid: '102.01', ask: '102.02' }] as const;
  assert.equal(meetsThreshold('open', books, '1'), true);
  assert.equal(meetsThreshold('open', books, '1.000000000000000001'), false);
  assert.equal(meetsThreshold('close', books, '2.02'), true);
  assert.equal(meetsThreshold('close', books, '2.019999999999999999'), false);
});

test('三所原生签名适配器核对 BTC 合约身份、OKX 面值和原生委托代码', async () => {
  const a = new bn.FakeBinance(), b = new by.FakeBybit(), c = new ok.FakeOkx(), symbol = 'BTCUSDT';
  const common = { nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }) };
  const binance = createBinanceConnector({ ...common, fetchImpl: a.fetch, now: () => a.clock });
  const bybit = createBybitConnector({ ...common, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const okx = createOkxConnector({ ...common, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });
  const signal = new AbortController().signal, send = { signal, beforeSend() {}, ackOnly: true };
  a.info = [bn.symbolInfo({ symbol, baseAsset: 'WBTC', contractType: 'PERPETUAL' })];
  b.instruments = [by.instrumentRow({ symbol, baseCoin: 'WBTC' })];
  c.instruments = [ok.instrumentRow('BTC-USDT-SWAP', { ctValCcy: 'WBTC' })];
  for (const venue of [binance, bybit, okx]) await assert.rejects(venue.instrument(symbol, { signal }));
  a.info[0]!.baseAsset = 'BTC'; b.instruments[0]!.baseCoin = 'BTC'; c.instruments[0]!.ctValCcy = 'BTC';
  const sizes = await Promise.all([binance, bybit, okx].map(async venue => (await venue.instrument(symbol, { signal })).contractSize));
  assert.deepEqual(sizes, ['1', '1', '0.1']);
  const binding = ok.binding(), order = ok.order({ symbol });
  await okx.place(binding, order, send);
  assert.equal(c.calls.find(call => call.path === '/api/v5/trade/order' && call.method === 'POST')?.body?.instId, 'BTC-USDT-SWAP');
});
