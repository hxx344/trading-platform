import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createExecutor } from '../src/executor.ts';
import { createVariationalConnector } from '../src/live/variational.ts';
import { VARIATIONAL_SESSION_FILE, createVariationalSession } from '../src/monitor/variational-session.ts';
import { SIM_ACCOUNTS, createSimulatedVenues } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { meetsThreshold, parseNativeTicket, type NativeTicket } from '../src/native-spread/model.ts';
import { isDynamicNativeSymbol, normalizeNativeSymbol } from '../src/native-spread/symbols.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';
import { createBinanceConnector } from '../src/live/binance.ts';
import { createBybitConnector } from '../src/live/bybit.ts';
import { createOkxConnector } from '../src/live/okx.ts';
import { cacheBounded } from '../src/live/values.ts';
import { createBookOperations, readPublicBook } from '../src/market/books.ts';
import { isNativeSymbol } from '../src/native-spread/symbols.ts';
import * as bn from './live-fake-binance.ts';
import * as by from './live-fake-bybit.ts';
import * as ok from './live-fake-okx.ts';
import { fakeVariationalToken } from './monitor-fake.ts';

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
  a.info = [bn.symbolInfo({ symbol, baseAsset: 'WBTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoW'], deliveryDate: 4_133_404_800_000 })];
  b.instruments = [by.instrumentRow({ symbol, baseCoin: 'WBTC', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  c.instruments = [ok.instrumentRow('BTC-USDT-SWAP', { ctValCcy: 'WBTC', instCategory: '1', ruleType: 'normal', expTime: '' })];
  for (const venue of [binance, bybit, okx]) await assert.rejects(venue.instrument(symbol, { signal }));
  a.info[0]!.baseAsset = 'BTC'; b.instruments[0]!.baseCoin = 'BTC'; c.instruments[0]!.ctValCcy = 'BTC';
  const sizes = await Promise.all([binance, bybit, okx].map(async venue => (await venue.instrument(symbol, { signal })).contractSize));
  assert.deepEqual(sizes, ['1', '1', '0.1']);
  const binding = ok.binding(), order = ok.order({ symbol });
  await okx.place(binding, order, send);
  assert.equal(c.calls.find(call => call.path === '/api/v5/trade/order' && call.method === 'POST')?.body?.instId, 'BTC-USDT-SWAP');
});

test('动态支持任意共有 USDT 永续合约并拒绝专用保留合约及跨类型合约', () => fixture(async h => {
  const arbRules = { symbol: 'ARBUSDT', kind: 'linear-perpetual' as const, settleAsset: 'USDT' as const, contractSize: '1', tickSize: '0.0001', quantityStep: '1', minQuantity: '1', maxQuantity: '100000', maxMarketQuantity: '10000', minNotional: '5', catalogVersion: 'v1' };
  h.binance.listInstrument(arbRules, { bid: '0.7080', ask: '0.7090' });
  h.bybit.listInstrument(arbRules, { bid: '0.7170', ask: '0.7180' });
  h.binance.setPositionMode(SIM_ACCOUNTS.binance, 'ARBUSDT', 'one-way');
  h.bybit.setPositionMode(SIM_ACCOUNTS.bybit, 'ARBUSDT', 'one-way');
  const ticket: NativeTicket = { symbol: 'ARBUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '10', slippageBps: 10 };
  const plan = await h.ex.nativePreview(ticket, SESSION);
  const jobId = h.ex.confirm(confirm(plan.id), SESSION).job.id;
  assert.equal((await settle(h, jobId)).status, 'completed');
  assert.equal(h.ex.recentJobs(20, 'native')[0]?.id, jobId);
  const closeManualId = h.ex.confirm(confirm((await h.ex.nativePreview({ ...ticket, action: 'close' }, SESSION)).id), SESSION).job.id;
  assert.equal((await settle(h, closeManualId)).status, 'completed');
  const autoArb: NativeTicket = { ...ticket, automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '20', rounds: 1 } };
  h.ex.startNative(confirm((await h.ex.nativePreview(autoArb, SESSION)).id), SESSION);
  await h.ex.tickNative();
  const openJob = h.ex.nativeState().jobs.find(item => item.legs[0]?.symbol === 'ARBUSDT' && item.id !== jobId && item.id !== closeManualId)!;
  await settle(h, openJob.id); await h.ex.tickNative();
  h.bybit.setBook('ARBUSDT', { bid: '0.7085', ask: '0.7092' });
  await h.ex.tickNative();
  const closeJob = h.ex.nativeState().jobs.find(item => item.legs[0]?.symbol === 'ARBUSDT' && item.action === 'close')!;
  assert.ok(closeJob);
  await settle(h, closeJob.id); await h.ex.tickNative();
  assert.equal(h.ex.nativeState().rules[0]?.phase, 'ended');
  for (const blocked of ['CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'BTCUSDC', 'USDT', 'ARB-USDT-SWAP', 'LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT']) {
    await assert.rejects(h.ex.nativePreview({ ...ticket, symbol: blocked }, SESSION), /原生 USDT 永续合约无效/);
  }
  assert.deepEqual(['LUNAUSDT', '1000PEPEUSDT', '1000000MOGUSDT', '1MBABYDOGEUSDT', '1INCHUSDT', 'LUNA2USDT', 'ARBUSDT'].map(isNativeSymbol), [false, false, false, false, true, true, true]);
}));

test('三所适配器动态解析与并发共享非白名单原生合约并拒绝 TRADIFI 或未开启 nativeSpreads', async () => {
  const a = new bn.FakeBinance(), b = new by.FakeBybit(), c = new ok.FakeOkx();
  const signal = new AbortController().signal, send = { signal, beforeSend() {}, ackOnly: true };
  const arbBn = bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Layer-2'], deliveryDate: 4_133_404_800_000 });
  const ethBn = bn.symbolInfo({ symbol: 'ETHUSDT', baseAsset: 'ETH', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['Layer-1'], deliveryDate: 4_133_404_800_000 });
  const tradifiArb = bn.symbolInfo({ symbol: 'ARBUSDT', baseAsset: 'ARB', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', underlyingSubType: ['Stock'], deliveryDate: 4_133_404_800_000 });
  a.info = [tradifiArb, ethBn];
  b.instruments = [by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  c.instruments = [ok.instrumentRow('ARB-USDT-SWAP', { ctValCcy: 'ARB', instCategory: '1', ruleType: 'normal', expTime: '' })];

  const plainBn = createBinanceConnector({ credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: () => a.clock });
  const plainBy = createBybitConnector({ credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const plainOk = createOkxConnector({ credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });
  for (const [venue, sym] of [[plainBn, 'ARBUSDT'], [plainBn, 'BTCUSDT'], [plainBy, 'ARBUSDT'], [plainOk, 'ARBUSDT']] as const) {
    await assert.rejects(venue.instrument(sym, { signal }));
  }

  const binance = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: () => a.clock });
  const bybit = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: () => b.clock });
  const okx = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock });

  await assert.rejects(binance.instrument('ARBUSDT', { signal }), /永续合约身份不符/);
  a.info = [arbBn, ethBn];
  const before = a.count('GET /fapi/v1/exchangeInfo');
  const [arbInst, ethInst] = await Promise.all([binance.instrument('ARBUSDT', { signal }), binance.instrument('ETHUSDT', { signal })]);
  assert.equal(arbInst.symbol, 'ARBUSDT'); assert.equal(ethInst.symbol, 'ETHUSDT');
  assert.equal(a.count('GET /fapi/v1/exchangeInfo'), before + 1);
  assert.equal((await bybit.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');
  assert.equal((await okx.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');
  await okx.place(ok.binding(), ok.order({ symbol: 'ARBUSDT', quantity: '10' }), send);
  assert.equal(c.calls.filter(call => call.path === '/api/v5/trade/order' && call.method === 'POST').at(-1)?.body?.instId, 'ARB-USDT-SWAP');

  const ops = createBookOperations(async (url, init) => {
    const host = new URL(url).hostname;
    return host === 'fapi.binance.com' ? a.fetch(url, init) : host === 'api.bybit.com' ? b.fetch(url, init) : c.fetch(url, init);
  });
  for (const venue of ['binance', 'bybit', 'okx'] as const) {
    const q = await ops.call('books.quote', { venue, symbol: 'ARBUSDT' }, signal) as { symbol: string };
    assert.equal(q.symbol, 'ARBUSDT');
  }
  assert.equal(c.calls.filter(call => call.path === '/api/v5/market/books').at(-1)?.params.get('instId'), 'ARB-USDT-SWAP');
  await assert.rejects(ops.call('books.quote', { venue: 'binance', symbol: 'BTCUSDC' }, signal), /合约无效/);
  await assert.rejects(readPublicBook('okx', 'USDT', signal, c.fetch), /不在可读合约内/);
});

test('三所连接器拒绝非加密/盘前/下架动态合约、保留专用合约与 OKX ledger 隔离并支持 Binance/Bybit 动态委托闭环', async () => {
  const signal = new AbortController().signal, nowFn = (clock: () => number) => clock;
  const bnValid = (symbol = 'NVDAUSDT', extra: bn.Row = {}) => bn.symbolInfo({
    symbol, baseAsset: symbol.slice(0, -4), contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoW'], deliveryDate: 4_133_404_800_000, ...extra,
  });
  for (const badBn of [
    bn.symbolInfo({ symbol: 'NVDAUSDT', baseAsset: 'NVDA', contractType: 'PERPETUAL' }),
    bnValid('NVDAUSDT', { underlyingType: 'EQUITY' }),
    bnValid('NVDAUSDT', { underlyingSubType: ['Pre-Market'] }),
    bnValid('NVDAUSDT', { underlyingSubType: ['Stock'] }),
    bnValid('NVDAUSDT', { underlyingSubType: undefined }),
    bnValid('NVDAUSDT', { deliveryDate: 1_800_100_000_000 }),
    bnValid('NVDAUSDT', { deliveryDate: undefined }),
  ]) {
    const a = new bn.FakeBinance();
    a.info = [badBn, bn.symbolInfo({ symbol: 'CLUSDT', contractType: 'TRADIFI_PERPETUAL' })];
    const conn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: a.fetch, now: nowFn(() => a.clock) });
    await assert.rejects(conn.instrument('NVDAUSDT', { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
    const readsBefore = a.count('GET /fapi/v1/exchangeInfo');
    a.clock += 60_000;
    await conn.instrument('CLUSDT', { signal });
    assert.equal(a.count('GET /fapi/v1/exchangeInfo'), readsBefore + 1);
  }

  for (const badBy of [
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: 'stock', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: 'xstocks', isPreListing: false, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: true, deliveryTime: '0' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '1800100000000' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '0', marketRegion: 'US' }),
    by.instrumentRow({ symbol: 'NVDAUSDT', baseCoin: 'NVDA', symbolType: '', isPreListing: false, deliveryTime: '0', underlyingTicker: 'NVDA' }),
  ]) {
    const b = new by.FakeBybit();
    b.instruments = [badBy, by.instrumentRow()];
    const conn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: b.fetch, now: nowFn(() => b.clock) });
    await assert.rejects(conn.instrument('NVDAUSDT', { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
  }
  const bInno = new by.FakeBybit();
  bInno.instruments = [by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: 'innovation', isPreListing: false, deliveryTime: '0' })];
  const byInnoConn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bInno.fetch, now: () => bInno.clock });
  assert.equal((await byInnoConn.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');

  for (const badOk of [
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA' }),
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '3', ruleType: 'normal', expTime: '' }),
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '4', ruleType: 'normal', expTime: '' }),
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '1', ruleType: 'pre_market', expTime: '' }),
    ok.instrumentRow('NVDA-USDT-SWAP', { ctValCcy: 'NVDA', instCategory: '1', ruleType: 'normal', expTime: '1800100000000' }),
  ]) {
    const c = new ok.FakeOkx();
    c.instruments = [badOk, ok.instrumentRow('CL-USDT-SWAP')];
    const conn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: c.fetch, now: () => c.clock, billSpacingMs: 0 });
    await assert.rejects(conn.instrument('NVDAUSDT', { signal }));
    assert.equal((await conn.instrument('CLUSDT', { signal })).symbol, 'CLUSDT');
  }
  const cCat2 = new ok.FakeOkx();
  cCat2.instruments = [
    ok.instrumentRow('ARB-USDT-SWAP', { ctValCcy: 'ARB', instCategory: '2', ruleType: 'normal', expTime: '' }),
    ok.instrumentRow('CL-USDT-SWAP'),
  ];
  const okxConn = createOkxConnector({ nativeSpreads: true, credentials: () => ok.CREDENTIALS, fetchImpl: cCat2.fetch, now: () => cCat2.clock, billSpacingMs: 0 });
  assert.equal((await okxConn.instrument('ARBUSDT', { signal })).symbol, 'ARBUSDT');
  await assert.rejects(okxConn.ledger!(ok.binding(), 'ARBUSDT', { from: ok.NOW - 60_000, to: ok.NOW }, { signal }), /合约或时间窗无效/);
  assert.deepEqual(await okxConn.ledger!(ok.binding(), 'CLUSDT', { from: ok.NOW - 60_000, to: ok.NOW }, { signal }), []);

  const aExec = new bn.FakeBinance(), bExec = new by.FakeBybit();
  aExec.info = [bnValid('ARBUSDT')];
  bExec.instruments = [by.instrumentRow({ symbol: 'ARBUSDT', baseCoin: 'ARB', symbolType: '', isPreListing: false, deliveryTime: '0' })];
  const plainBn = createBinanceConnector({ credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: aExec.fetch, now: () => aExec.clock });
  const plainBy = createBybitConnector({ credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bExec.fetch, now: () => bExec.clock });
  await assert.rejects(plainBn.place(bn.binding(), bn.order({ symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7' }), { signal, beforeSend() {} }), bn.kind('not-sent'));
  await assert.rejects(plainBy.account(by.binding(), ['ARBUSDT'], { signal }), by.kind('read-failed'));

  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: aExec.fetch, now: () => aExec.clock });
  const byConn = createBybitConnector({ nativeSpreads: true, credentials: () => ({ apiKey: by.KEY, apiSecret: by.SECRET }), fetchImpl: bExec.fetch, now: () => bExec.clock });
  const bnSnap = await bnConn.account(bn.binding(), ['ARBUSDT'], { signal });
  assert.equal(bnSnap.positionModes.ARBUSDT, 'one-way');
  const bnReq = bn.order({ clientOrderId: 'pa1-111111111111111111111111-0', symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7', timeInForce: 'gtc' });
  const bnAck = await bnConn.place(bn.binding(), bnReq, { signal, beforeSend() {}, ackOnly: true });
  assert.equal(bnAck.status, 'expired');
  aExec.orders.get(bnReq.clientOrderId)!.status = 'NEW';
  assert.equal((await bnConn.query(bn.binding(), bnReq, { signal, remoteId: bnAck.remoteId }))?.status, 'new');
  assert.equal((await bnConn.cancel(bn.binding(), bnReq, { signal, beforeSend() {}, remoteId: bnAck.remoteId })).status, 'canceled');

  const bySnap = await byConn.account(by.binding(), ['ARBUSDT'], { signal });
  assert.equal(bySnap.positionModes.ARBUSDT, 'one-way');
  const byReq = by.order({ clientOrderId: 'pa1-222222222222222222222222-0', symbol: 'ARBUSDT', quantity: '10', limitPrice: '0.7', timeInForce: 'gtc' });
  const byAck = await byConn.place(by.binding(), byReq, { signal, beforeSend() {}, ackOnly: true });
  assert.equal(byAck.status, 'acknowledged');
  bExec.orders.at(-1)!.orderStatus = 'New'; bExec.orders.at(-1)!.cumExecQty = '0';
  assert.equal((await byConn.query(by.binding(), byReq, { signal, remoteId: byAck.remoteId }))?.status, 'new');
  assert.equal((await byConn.cancel(by.binding(), byReq, { signal, beforeSend() {}, remoteId: byAck.remoteId })).status, 'canceled');
});

test('cacheBounded 优先清理过期条目并按 LRU 淘汰非 pin 键且永不淘汰 pinned 键', () => {
  const pinned = new Set(['PIN1', 'PIN_EXPIRED']);
  const cache = new Map<string, { value: string; expiresAt: number }>();
  cacheBounded(cache, 'PIN1', { value: 'p1', expiresAt: 200 }, 100, pinned, 3);
  cacheBounded(cache, 'PIN_EXPIRED', { value: 'pe', expiresAt: 50 }, 100, pinned, 3);
  cacheBounded(cache, 'OLD_LIVE', { value: 'old', expiresAt: 300 }, 100, pinned, 3);
  cacheBounded(cache, 'EXP', { value: 'exp', expiresAt: 80 }, 100, pinned, 4);
  // Adding a 5th entry with max=4 evicts expired non-pinned 'EXP' before 'OLD_LIVE' or pinned keys.
  cacheBounded(cache, 'NEW_LIVE', { value: 'new', expiresAt: 300 }, 100, pinned, 4);
  assert.deepEqual([...cache.keys()], ['PIN1', 'PIN_EXPIRED', 'OLD_LIVE', 'NEW_LIVE']);
  // Refreshing 'OLD_LIVE' makes 'NEW_LIVE' the oldest live non-pinned key.
  cacheBounded(cache, 'OLD_LIVE', { value: 'old2', expiresAt: 350 }, 100, pinned, 4);
  cacheBounded(cache, 'LATEST', { value: 'latest', expiresAt: 350 }, 100, pinned, 4);
  assert.deepEqual([...cache.keys()], ['PIN1', 'PIN_EXPIRED', 'OLD_LIVE', 'LATEST']);
});

test('动态 1:1 加密合约筛选与拒绝倍数合约/大宗/海力士/ANT/LUNA/USDT', () => {
  for (const okSym of ['BTCUSDT', 'ETHUSDT', 'KAITOUSDT', 'SUIUSDT', 'SOLUSDT']) {
    assert.equal(isDynamicNativeSymbol(okSym), true, okSym);
  }
  assert.equal(normalizeNativeSymbol('kaito'), 'KAITOUSDT');
  assert.equal(normalizeNativeSymbol('KAITO-USDT-SWAP'), 'KAITOUSDT');
  assert.equal(normalizeNativeSymbol('KAITO-USD-PERP'), 'KAITOUSDT');
  for (const bad of ['1000PEPEUSDT', '1MBABYDOGEUSDT', '1000000MOGUSDT', 'CLUSDT', 'BZUSDT', 'SKHYUSDT', 'SKHYNIXUSDT', 'XAUUSDT', 'ANTUSDT', 'LUNAUSDT', 'USDT']) {
    assert.equal(isDynamicNativeSymbol(bad), false, bad);
    assert.throws(() => parseNativeTicket({ ...manual, symbol: bad }));
  }
});

test('Variational 原生连接器：首腿与对冲开平、动态币种、未知单转 attention 不查无重发、移除立即撤销凭据', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-native-'));
  let now = Date.UTC(2026, 11, 1, 8, 0, 0);
  const addr = '0x111122223333444455556666777788889999aaaa';
  const token1 = fakeVariationalToken(now + 3_600_000, 'v1', addr);
  const token2 = fakeVariationalToken(now + 7_200_000, 'v2', addr);
  const llToken = 'll-refresh-token-1234567890abcdefghijklm';
  let marketCalls = 0;
  let forceUncertain = false;
  let lastOrderId = 0;
  const positions: { underlying: string; qty: string }[] = [];

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/me') {
      return new Response(JSON.stringify({ token: token1, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/auth/refresh') {
      return new Response(JSON.stringify({ token: token2 }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'set-cookie': `vr-token=${token2}; Path=/; HttpOnly` },
      });
    }
    if (parsed.pathname === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: { underlying: string }; qty: string };
      return new Response(JSON.stringify({
        quote_id: `q-${++lastOrderId}`,
        instrument: { underlying: body.instrument.underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
        qty: body.qty,
        bid: '70.10',
        ask: '70.12',
        mark_price: '70.11',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '1', max_qty: '100000', min_qty_tick: '1' }, ask: { min_qty: '1', max_qty: '100000', min_qty_tick: '1' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/orders/new/market') {
      marketCalls++;
      if (forceUncertain) return new Response('gateway error', { status: 502 });
      const body = JSON.parse(String(init.body ?? '{}')) as { quote_id: string; side: 'buy' | 'sell' };
      const existing = positions.find(p => p.underlying === 'KAITO');
      const delta = body.side === 'buy' ? 10 : -10;
      if (existing) existing.qty = String(Number(existing.qty) + delta);
      else positions.push({ underlying: 'KAITO', qty: String(delta) });
      return new Response(JSON.stringify({
        rfq_id: `rfq-${marketCalls}`,
        side: body.side,
        qty: '10',
        filled_qty: '10',
        execution_price: body.side === 'buy' ? '70.12' : '70.10',
        status: 'cleared',
        updated_at: new Date(now).toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/positions') {
      return new Response(JSON.stringify(positions.filter(p => Number(p.qty) !== 0).map(p => ({
        position_info: {
          instrument: { underlying: p.underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC' },
          qty: p.qty,
        },
      }))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (parsed.pathname === '/api/orders/v2') {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => new Response(JSON.stringify({
    listings: [{ ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '2.0015', funding: { interval_seconds: 3600, next: { annualized_rate: '0.1' } } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now;
  fakeBn.fillAll = true;
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 })];
  const liveAster = <T extends { capabilities: { transport: string } }>(c: T): T => Object.assign(Object.create(Object.getPrototypeOf(c)), c, { capabilities: { ...c.capabilities, transport: 'live' as const } });
  const { aster, asterTrading } = createSimulatedVenues(() => now);
  const asterLive = liveAster(aster), asterTradingLive = liveAster(asterTrading);
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: fakeBn.fetch, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeSpreads: true, connectors: [bnConn, varConn], transfers: asterLive, adl: asterTradingLive, positions: asterTradingLive, now: () => now, budgets: { callTimeoutMs: 500 } });

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    assert.equal(ex.nativeState().venues.includes('variational'), false, '未配置会话时不应暴露 variational 执行');
    await session.update({ token: token1, llToken, revision: 0 });
    const creds = session.tradingCredentials()!;
    ex.registerAccount({ venue: 'variational', environment: 'mainnet', accountId: creds.address!, accountMode: 'one-way', credentialVersion: creds.credentialVersion });
    assert.ok(ex.nativeState().venues.includes('variational'));

    // 1. Var as lead leg (long Var / short Binance) + manual close (Var hedge or lead)
    const leadTicket: NativeTicket = { symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '10', slippageBps: 50 };
    const leadPlan = await ex.nativePreview(leadTicket, SESSION);
    const openJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(leadPlan.id), SESSION).job.id);
    assert.equal(openJob.status, 'completed');
    assert.equal(marketCalls, 1);

    // Refresh vr-token in background: credentialVersion preserved, hedge execution succeeds
    now += 4_000; fakeBn.clock = now;
    const ref = await session.refreshNow({ revision: 1 });
    assert.equal(ref.rotated, true);
    const closeTicket: NativeTicket = { symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'close', quantity: '10', slippageBps: 50 };
    const closePlan = await ex.nativePreview(closeTicket, SESSION);
    const closeJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(closePlan.id), SESSION).job.id);
    assert.equal(closeJob.status, 'completed');

    // 2. Uncertain POST with remoteId=null must NEVER transition to not-created or resend (L039/L093/L212)
    forceUncertain = true;
    const beforeCalls = marketCalls;
    const uPlan = await ex.nativePreview(leadTicket, SESSION);
    const uId = ex.confirm(confirm(uPlan.id), SESSION).job.id;
    const uJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, uId);
    assert.equal(uJob.status, 'attention');
    assert.equal(uJob.locked, true);
    assert.equal(marketCalls, beforeCalls + 1, '未知状态绝不重发');
    assert.match(uJob.reason ?? '', /无法按客户订单号反查|人工/);
    await ex.acknowledge(uId, randomUUID(), SESSION);

    // 3. Removing Var token immediately revokes tradingCredentials (L207) and prevents placement
    forceUncertain = false;
    await session.remove({ revision: 2 });
    assert.equal(session.tradingCredentials(), null);
    assert.equal(varConn.available?.(), false);
    ex.unregisterAccount('variational');
    assert.equal(ex.nativeState().venues.includes('variational'), false);
    await assert.rejects(ex.nativePreview(leadTicket, SESSION), /variational|未连接|账户/i);
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Variational 保护价下截断不越界，余量不足拒发置 price_moved 且自动规则保持 waiting；/me 预读失败走 not-sent，无撤单能力超时收敛', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-guard-'));
  let now = Date.UTC(2026, 11, 2, 9, 0, 0);
  const addr = '0x9999888877776666555544443333222211110000';
  const tok = fakeVariationalToken(now + 3_600_000, 'guard', addr);
  let failMe = false;
  let ackNoStatus = false;
  let marketCalls = 0;
  let indicativeCalls = 0;
  let flipOnPlaceCall = 0;
  let askQuote = '100.00';

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/me') {
      if (failMe) return new Response('gateway down', { status: 502 });
      return new Response(JSON.stringify({ token: tok, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/quotes/indicative') {
      indicativeCalls++;
      if (flipOnPlaceCall > 0 && indicativeCalls >= flipOnPlaceCall) askQuote = '100.25';
      const body = JSON.parse(String(init.body ?? '{}')) as { qty: string };
      return new Response(JSON.stringify({
        quote_id: `q-g-${now}-${indicativeCalls}`,
        instrument: { underlying: 'KAITO', instrument_type: 'perpetual_future', settlement_asset: 'USDC', funding_interval_s: 3600 },
        qty: body.qty,
        bid: '99.95',
        ask: askQuote,
        mark_price: '100.00',
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '1', max_qty: '1000', min_qty_tick: '1' }, ask: { min_qty: '1', max_qty: '1000', min_qty_tick: '1' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/new/market') {
      marketCalls++;
      if (ackNoStatus) {
        return new Response(JSON.stringify({ rfq_id: `ack-only-${marketCalls}` }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ rfq_id: `m-${marketCalls}`, side: 'buy', qty: '1', filled_qty: '1', execution_price: askQuote, status: 'cleared', updated_at: new Date(now).toISOString() }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/positions' || p === '/api/orders/v2') return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => new Response(JSON.stringify({
    listings: [{ ticker: 'KAITO-PERP', contract_type: 'perpetual', name: 'Kaito', mark_price: '100', funding: { interval_seconds: 3600, next: { annualized_rate: '0.05' } } }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now; fakeBn.fillAll = true;
  fakeBn.info = [bn.symbolInfo({ symbol: 'KAITOUSDT', baseAsset: 'KAITO', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 })];
  const bnFetch: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/fapi/v1/ticker/bookTicker'
    ? bn.json({ lastUpdateId: 1027024, symbol: 'KAITOUSDT', bidPrice: '102.00', bidQty: '31.0', askPrice: '102.10', askQty: '12.5', time: now - 250 })
    : fakeBn.fetch(String(url), init ?? {});
  const liveAster = <T extends { capabilities: { transport: string } }>(c: T): T => Object.assign(Object.create(Object.getPrototypeOf(c)), c, { capabilities: { ...c.capabilities, transport: 'live' as const } });
  const { aster, asterTrading } = createSimulatedVenues(() => now);
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: bnFetch as never, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  const ex = createExecutor({ store, environment: 'mainnet', nativeSpreads: true, connectors: [bnConn, varConn], transfers: liveAster(aster), adl: liveAster(asterTrading), positions: liveAster(asterTrading), now: () => now, budgets: { callTimeoutMs: 500, unresolvedGraceMs: 200 } });

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    await session.update({ token: tok, revision: 0 });
    const creds = session.tradingCredentials()!;
    const binding = { venue: 'variational' as const, environment: 'mainnet' as const, accountId: creds.address!, accountMode: 'one-way' as const, credentialVersion: creds.credentialVersion };
    ex.registerAccount(binding);

    // P0: limitPrice === ask (0 bp headroom) and 0.5 bp (< 1 bp MIN_LEAD_SLIPPAGE) must refuse before send without calling /orders/new/market
    const ac = new AbortController();
    for (const tightLimit of ['100.00', '100.005']) {
      await assert.rejects(
        varConn.place(binding, { clientOrderId: 'c1', symbol: 'KAITOUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'limit', limitPrice: tightLimit, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string; reasonCode?: string }).kind === 'not-sent' && (err as { reasonCode?: string }).reasonCode === 'price_moved',
      );
    }
    assert.equal(marketCalls, 0);

    // P2-1: Auto rule with tight ask moving between preview/guard and place() yields price_moved and stays in 'waiting'
    const autoTicket: NativeTicket = {
      symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 10,
      automation: { openPercent: '1', closePercent: '0.2', maxLegUsdt: '200', rounds: 1 },
    };
    const plan = await ex.nativePreview(autoTicket, SESSION);
    ex.startNative(confirm(plan.id), SESSION);
    const rule = ex.nativeState().rules[0]!;
    askQuote = '100.00';
    await ex.tickNative();
    const ruleJobId = ex.nativeState().jobs[0]?.id;
    assert.ok(ruleJobId);
    // Next indicative (+1) is guardLead (keeps 100.00); call after (+2) is place() pre-send quote -> flips to 100.25 -> price_moved
    flipOnPlaceCall = indicativeCalls + 2;
    const priceJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ruleJobId);
    assert.equal(priceJob.status, 'failed');
    assert.equal(priceJob.endCode, 'price_moved');
    assert.equal(marketCalls, 0);
    await ex.tickNative();
    assert.equal(ex.nativeState().rules.find(r => r.id === rule.id)?.phase, 'waiting');
    ex.stopNative(rule.id);
    await ex.tickNative();

    // P2-3: cancelable: false + acknowledged (no status) enters withdraw and bounds cleanly to attention without calling cancel()
    flipOnPlaceCall = 0;
    askQuote = '100.00';
    ackNoStatus = true;
    const ackPlan = await ex.nativePreview({ symbol: 'KAITOUSDT', longVenue: 'variational', shortVenue: 'binance', action: 'open', quantity: '1', slippageBps: 20 }, SESSION);
    const ackId = ex.confirm(confirm(ackPlan.id), SESSION).job.id;
    await ex.tick();
    ex.requestStop(ackId, randomUUID(), SESSION);
    await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ackId, { stepMs: 250 });
    const ackJob = ex.recentJobs(10, 'native').find(j => j.id === ackId)!;
    assert.equal(ackJob.status, 'attention');
    assert.match(ackJob.reason ?? '', /不支持撤单/);
    await ex.acknowledge(ackId, randomUUID(), SESSION);
    assert.equal(varConn.capabilities.cancelable, false);

    // P2-2: requireCreds(true) with missing address & failing /api/me throws 'not-sent' (never 'read-failed')
    const meDir = mkdtempSync(join(tmpdir(), 'tp-var-me-fail-'));
    try {
      const tokNoAddr = fakeVariationalToken(now + 3_600_000, 'noaddr');
      writeFileSync(join(meDir, VARIATIONAL_SESSION_FILE), JSON.stringify({ version: 1, revision: 1, token: tokNoAddr, updatedAt: new Date(now).toISOString() }), { mode: 0o600 });
      failMe = true;
      const meSession = createVariationalSession({ dir: meDir, fetcher: varFetch as never, now: () => now, log: () => {} });
      const meVarConn = createVariationalConnector({ session: meSession, fetcher: varFetch as never, statsFetch, now: () => now });
      try {
        await assert.rejects(
          meVarConn.place({ ...binding, accountId: creds.address! }, { clientOrderId: 'c2', symbol: 'KAITOUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
          (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
        );
      } finally {
        meSession.stop();
      }
    } finally {
      rmSync(meDir, { recursive: true, force: true });
    }
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Variational 放开 28800s 与 14400s 加密永续且发送固定 funding_interval_s=3600；途中切换周期仍可平仓，非加密/swap/超长及 quote/place 均拦截', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-intervals-'));
  let now = Date.UTC(2026, 11, 2, 10, 0, 0);
  const addr = '0x22223333444455556666777788889999aaaabbbb';
  const tok = fakeVariationalToken(now + 3_600_000, 'iv', addr);
  const seenInstruments: unknown[] = [];
  let statsFetchCalls = 0;
  let marketCalls = 0;
  let btcIntervalS = 28_800;
  let statsMode: 'ok' | '500' | 'malformed' = 'ok';
  const positions: { underlying: string; qty: string }[] = [];

  const varFetch = async (url: string, init: RequestInit = {}) => {
    const p = new URL(url).pathname;
    if (p === '/api/me') {
      return new Response(JSON.stringify({ token: tok, address: addr }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/quotes/indicative') {
      const body = JSON.parse(String(init.body ?? '{}')) as { instrument: Record<string, unknown>; qty: string };
      seenInstruments.push(body.instrument);
      const underlying = String(body.instrument.underlying);
      const price = underlying === 'BTC' ? '60000' : '0.14';
      const bid = underlying === 'BTC' ? '59990' : '0.139';
      const ask = underlying === 'BTC' ? '60010' : '0.141';
      return new Response(JSON.stringify({
        quote_id: `q-iv-${seenInstruments.length}`,
        instrument: body.instrument,
        qty: body.qty,
        bid,
        ask,
        mark_price: price,
        timestamp: new Date(now).toISOString(),
        qty_limits: { bid: { min_qty: '0.001', max_qty: '100', min_qty_tick: '0.001' }, ask: { min_qty: '0.001', max_qty: '100', min_qty_tick: '0.001' } },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/new/market') {
      marketCalls++;
      const body = JSON.parse(String(init.body ?? '{}')) as { side: 'buy' | 'sell'; is_reduce_only: boolean };
      const delta = body.side === 'buy' ? 0.1 : -0.1;
      const existing = positions.find(item => item.underlying === 'BTC');
      if (existing) existing.qty = String(Number(existing.qty) + delta);
      else positions.push({ underlying: 'BTC', qty: String(delta) });
      return new Response(JSON.stringify({
        rfq_id: `rfq-iv-${marketCalls}`,
        side: body.side,
        qty: '0.1',
        filled_qty: '0.1',
        execution_price: body.side === 'buy' ? '60010' : '59990',
        status: 'cleared',
        updated_at: new Date(now).toISOString(),
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/positions') {
      return new Response(JSON.stringify(positions.filter(item => Math.abs(Number(item.qty)) > 1e-12).map(item => ({
        position_info: { instrument: { underlying: item.underlying, instrument_type: 'perpetual_future', settlement_asset: 'USDC' }, qty: item.qty },
      }))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (p === '/api/orders/v2') {
      return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };

  const statsFetch = async () => {
    statsFetchCalls++;
    if (statsMode === '500') return new Response('unavailable', { status: 500 });
    if (statsMode === 'malformed') return new Response(JSON.stringify({ error: 'rate limited' }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({
      listings: [
        { ticker: 'BTC-PERP', contract_type: 'perpetual', name: 'Bitcoin', mark_price: '60000', funding: { interval_seconds: btcIntervalS, next: { annualized_rate: '0.1095' } } },
        { ticker: 'WIF-PERP', contract_type: 'perpetual', name: 'dogwifhat', mark_price: '0.14', funding: { interval_seconds: 14_400, next: { annualized_rate: '0.1095' } } },
        { ticker: 'AAPL-PERP', contract_type: 'perpetual', name: 'Apple Inc.', mark_price: '230', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'EIDO-PERP', contract_type: 'perpetual', name: 'iShares ETF', mark_price: '11', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'US500-PERP', contract_type: 'perpetual', name: 'US 500 Index', mark_price: '6000', funding: { interval_seconds: 28_800, next: { annualized_rate: '0' } } },
        { ticker: 'GOLD-SWAP', contract_type: 'swap', name: 'Gold Swap', mark_price: '3600', funding: { interval_seconds: 86_400, next: { annualized_rate: '0.02' } } },
        { ticker: 'FOOSWAP-SWAP', contract_type: 'swap', name: 'Foo Crypto Swap', mark_price: '12', funding: { interval_seconds: 86_400, next: { annualized_rate: '0.02' } } },
      ],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const session = createVariationalSession({ dir, fetcher: varFetch as never, now: () => now, log: () => {} });
  const store = openStore(join(dir, 'executor.sqlite'));
  const fakeBn = new bn.FakeBinance();
  fakeBn.clock = now;
  fakeBn.fillAll = true;
  fakeBn.info = [
    bn.symbolInfo({ symbol: 'BTCUSDT', baseAsset: 'BTC', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 }),
    bn.symbolInfo({ symbol: 'WIFUSDT', baseAsset: 'WIF', contractType: 'PERPETUAL', underlyingType: 'COIN', underlyingSubType: ['PoS'], deliveryDate: 4_133_404_800_000 }),
  ];
  const bnFetch: typeof fetch = async (url, init) => new URL(String(url)).pathname === '/fapi/v1/ticker/bookTicker'
    ? bn.json({ lastUpdateId: 1027024, symbol: 'BTCUSDT', bidPrice: '60020', bidQty: '5', askPrice: '60030', askQty: '5', time: now - 200 })
    : fakeBn.fetch(String(url), init ?? {});
  const bnConn = createBinanceConnector({ nativeSpreads: true, credentials: () => ({ apiKey: bn.KEY, apiSecret: bn.SECRET }), fetchImpl: bnFetch as never, now: () => now });
  const varConn = createVariationalConnector({ session, fetcher: varFetch as never, statsFetch, now: () => now });
  const { aster, asterTrading } = createSimulatedVenues(() => now);
  const liveAster = <T extends { capabilities: { transport: string } }>(c: T): T => Object.assign(Object.create(Object.getPrototypeOf(c)), c, { capabilities: { ...c.capabilities, transport: 'live' as const } });
  const ex = createExecutor({ store, environment: 'mainnet', nativeSpreads: true, connectors: [bnConn, varConn], transfers: liveAster(aster), adl: liveAster(asterTrading), positions: liveAster(asterTrading), now: () => now });

  try {
    ex.acquire();
    ex.registerAccount(bn.binding());
    await session.update({ token: tok, revision: 0 });
    const creds = session.tradingCredentials()!;
    const varBinding = { venue: 'variational' as const, environment: 'mainnet' as const, accountId: creds.address!, accountMode: 'one-way' as const, credentialVersion: creds.credentialVersion };
    ex.registerAccount(varBinding);

    const ac = new AbortController();
    // 1. BTC (28800s) fresh statsFetch & WIF (14400s) statsCache hit
    const btcInst = await varConn.instrument('BTCUSDT', { signal: ac.signal });
    assert.equal(btcInst.symbol, 'BTCUSDT');
    assert.equal(btcInst.settleAsset, 'USDC');
    const wifInst = await varConn.instrument('WIFUSDT', { signal: ac.signal });
    assert.equal(wifInst.symbol, 'WIFUSDT');
    assert.equal(statsFetchCalls, 1, '第 2 次查询应命中 statsCache');

    // 2. Full open + mid-position funding interval change (28800 -> 14400 -> 3600) + manual close completed
    const openPlan = await ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', action: 'open', quantity: '0.1', slippageBps: 20 }, SESSION);
    assert.ok(openPlan.id);
    assert.equal(openPlan.legs.length, 2);
    assert.equal(openPlan.legs[0]!.symbol, 'BTCUSDT');
    const openJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(openPlan.id), SESSION).job.id);
    assert.equal(openJob.status, 'completed');

    for (let step = 0; step < 5; step++) {
      now += 13_000; fakeBn.clock = now;
      assert.equal(ex.acquire(), true);
    }
    btcIntervalS = 14_400;
    const closePlan = await ex.nativePreview({ symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'variational', action: 'close', quantity: '0.1', slippageBps: 20 }, SESSION);
    assert.equal(closePlan.legs[1]!.reduceOnly, true);
    btcIntervalS = 3_600;
    const closeJob = await settle({ ex, advance(ms) { now += ms; fakeBn.clock = now; ex.acquire(); } } as Harness, ex.confirm(confirm(closePlan.id), SESSION).job.id);
    assert.equal(closeJob.status, 'completed');

    // 3. Sent indicative instruments strictly keep funding_interval_s = 3600
    assert.ok(seenInstruments.length >= 2);
    for (const inst of seenInstruments) {
      assert.deepEqual(Object.keys(inst as object).sort(), ['funding_interval_s', 'instrument_type', 'settlement_asset', 'underlying']);
      assert.equal((inst as { funding_interval_s: number }).funding_interval_s, 3600);
      assert.equal((inst as { instrument_type: string }).instrument_type, 'perpetual_future');
      assert.equal((inst as { settlement_asset: string }).settlement_asset, 'USDC');
    }

    // 4. Reject equity, etf, index, swap (both commodity and crypto-named), >16-char base, and unlisted across instrument/quote/place (both open and reduceOnly)
    const rejectedNonCrypto = ['AAPLUSDT', 'EIDOUSDT', 'US500USDT', 'GOLDUSDT', 'FOOSWAPUSDT'];
    for (const sym of rejectedNonCrypto) {
      await assert.rejects(varConn.instrument(sym, { signal: ac.signal }), /不是 Variational 加密永续合约/);
      await assert.rejects(varConn.quote(sym, { signal: ac.signal }), /不是 Variational 加密永续合约/);
      for (const reduceOnly of [false, true]) {
        await assert.rejects(
          varConn.place(varBinding, { clientOrderId: `bad-${reduceOnly}`, symbol: sym, side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
          (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
        );
      }
    }
    await assert.rejects(varConn.instrument('NOTLISTEDUSDT', { signal: ac.signal }), /未上架 NOTLISTED 永续合约/);
    await assert.rejects(varConn.quote('NOTLISTEDUSDT', { signal: ac.signal }), /未上架 NOTLISTED 永续合约/);
    for (const reduceOnly of [false, true]) {
      await assert.rejects(
        varConn.place(varBinding, { clientOrderId: `unlisted-${reduceOnly}`, symbol: 'NOTLISTEDUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
      );
    }
    await assert.rejects(varConn.instrument('ABCDEFGHIJKLMNOPQUSDT', { signal: ac.signal }), /不在 Variational 原生可交易合约内/);
    await assert.rejects(varConn.quote('ABCDEFGHIJKLMNOPQUSDT', { signal: ac.signal }), /不在 Variational 可读合约内/);
    await assert.rejects(
      varConn.place(varBinding, { clientOrderId: 'bad-len', symbol: 'ABCDEFGHIJKLMNOPQUSDT', side: 'buy', positionSide: 'long', quantity: '1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
      (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
    );

    // 5. L084: reduceOnly place succeeds on both HTTP 500 and HTTP 200 malformed stats (no listings), while non-reduceOnly refuses
    for (const mode of ['500', 'malformed'] as const) {
      for (let step = 0; step < 5; step++) {
        now += 13_000; fakeBn.clock = now;
        assert.equal(ex.acquire(), true);
      }
      statsMode = mode;
      const reduceReport = await varConn.place(
        varBinding,
        { clientOrderId: `red-${mode}`, symbol: 'BTCUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: true },
        { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' },
      );
      assert.equal(reduceReport.status, 'filled');
      await assert.rejects(
        varConn.place(varBinding, { clientOrderId: `open-${mode}`, symbol: 'BTCUSDT', side: 'buy', positionSide: 'long', quantity: '0.1', type: 'market', limitPrice: null, timeInForce: 'ioc', reduceOnly: false }, { signal: ac.signal, beforeSend() {}, positionMode: 'one-way' }),
        (err: unknown) => err instanceof Error && 'kind' in err && (err as { kind: string }).kind === 'not-sent',
      );
    }
    statsMode = 'ok';

    const sharedMap = new Map([
      ['BTC', { symbol: 'BTC', contractType: 'perpetual', category: 'crypto', fundingIntervalS: 28_800, markPrice: 60_000 }],
      ['AAPL', { symbol: 'AAPL', contractType: 'perpetual', category: 'equity', fundingIntervalS: 28_800, markPrice: 230 }],
      ['GOLD', { symbol: 'GOLD', contractType: 'swap', category: 'commodity', fundingIntervalS: 86_400, markPrice: 3_600 }],
    ]);
    const sharedConn = createVariationalConnector({
      session,
      fetcher: varFetch as never,
      statsLookup: base => sharedMap.get(base) ?? null,
      statsFetch: async () => { throw new Error('不应走回退 statsFetch'); },
      now: () => now,
    });
    assert.equal((await sharedConn.instrument('BTCUSDT', { signal: ac.signal })).symbol, 'BTCUSDT');
    await assert.rejects(sharedConn.instrument('AAPLUSDT', { signal: ac.signal }), /不是 Variational 加密永续合约/);
    await assert.rejects(sharedConn.instrument('GOLDUSDT', { signal: ac.signal }), /不是 Variational 加密永续合约/);
    await assert.rejects(sharedConn.quote('AAPLUSDT', { signal: ac.signal }), /不是 Variational 加密永续合约/);
  } finally {
    session.stop();
    ex.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
