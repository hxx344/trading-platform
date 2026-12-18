import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';
import { createExecutor } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { SimulatedVenue } from '../src/sim-venue.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { parseNativeTicket, type NativeLadder } from '../src/native-contracts.ts';
import { ladderTargets } from '../src/native-spread/ladder.ts';

const levels = [
  { openPercent: '1', closePercent: '0', targetUsdt: '1000' },
  { openPercent: '2', closePercent: '1', targetUsdt: '2000' },
  { openPercent: '3', closePercent: '2', targetUsdt: '3000' },
];
const ticket = (changes: Partial<NativeLadder> = {}) => ({
  symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0', slippageBps: 10,
  automation: { openPercent: '1', closePercent: '0', maxLegUsdt: '3000', rounds: 1,
    ladder: { levels, minOrderUsdt: '20', maxOrderUsdt: '400', repeat: false, ...changes } },
});
async function fixture(run: (h: Harness) => Promise<void>, notionalLimits?: { perJob: string; totalOpen: string }) {
  const h = createHarness({ nativeSpread: true, notionalLimits });
  try { bindAccounts(h.ex); await run(h); } finally { h.ex.close(); h.dispose(); }
}
const command = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const rule = (h: Harness) => h.ex.nativeState().rules[0]!;
const stored = (h: Harness) => JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules').get()!.json));
const start = async (h: Harness, changes?: Partial<NativeLadder>) => {
  const preview = await h.ex.nativePreview(ticket(changes), SESSION);
  h.ex.startNative(command(preview.id), SESSION);
  return preview.id;
};
async function order(h: Harness, action: 'open' | 'close', quantity: string) {
  await h.ex.tickNative();
  const job = h.ex.nativeState().jobs.find(item => item.status === 'accepted');
  assert.ok(job, JSON.stringify(rule(h)));
  assert.equal(job.action, action);
  assert.deepEqual(job.legs.map(leg => leg.plannedQuantity), [quantity, quantity]);
  assert.equal((await settle(h, job.id)).status, 'completed');
  await h.ex.tickNative();
  const { held } = rule(h);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long'), held);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'BTCUSDT', 'short'), held);
  return held;
}

test('梯度输入严格校验阈值、额度、档序、循环和数量，不接纳客户端伪造的换算依据', () => fixture(async h => {
  for (const change of [{ levels: [] }, { levels: [levels[0], levels[0], levels[2]] }, { minOrderUsdt: '401' },
    { levels: [levels[0], { ...levels[1], closePercent: '2' }, levels[2]] }, { levels: [levels[0], levels[2], levels[1]] }]) {
    assert.throws(() => parseNativeTicket(ticket(change)), { code: 'native_ladder' });
  }
  await assert.rejects(h.ex.nativePreview(ticket({ maxOrderUsdt: '50' }), SESSION), /单笔上限不足/);
  const preview = await h.ex.nativePreview(ticket(), SESSION);
  assert.ok('native' in preview.intent);
  await assert.rejects(h.ex.nativePreview(preview.intent.native, SESSION), /执行服务/);
  assert.throws(() => h.ex.confirm(command(preview.id), SESSION), { code: 'native_preview' });
  assert.equal(h.binance.arrived.place, 0);
}));

test('存档中的梯度换算步长损坏时保留占用并转人工，不能按固定数量恢复交易', () => fixture(async h => {
  const id = await start(h);
  const record = stored(h);
  record.amountLadder.ladder.sizing.step = '0';
  h.store.db.prepare('UPDATE native_spread_rules SET json=? WHERE id=?').run(JSON.stringify(record), id);
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'review');
  assert.match(rule(h).note, /金额梯度/);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  await assert.rejects(h.ex.nativePreview(ticket(), SESSION), { code: 'native_owned' });
}));

test('梯度分批按实成交补仓，重启接管在途任务，跳档减仓，平至零才计轮', () => fixture(async h => {
  const id = await start(h);
  assert.equal(stored(h).phase, 'review');
  assert.equal(stored(h).ticket.automation.ladder, undefined);
  assert.equal(stored(h).sustainedOpen, undefined);
  assert.deepEqual(ladderTargets(rule(h).ticket.automation.ladder!), ['0.01', '0.02', '0.03']);
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.003' });
  assert.equal(await order(h, 'open', '0.004'), '0.003');
  await h.ex.tickNative();
  const pending = stored(h);
  assert.equal(pending.stopping, true);
  assert.equal(pending.amountLadder.continuing.jobId, pending.pending.jobId);
  assert.equal((await settle(h, pending.pending.jobId)).status, 'completed');
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  await h.ex.tickNative();
  assert.equal(rule(h).held, '0.007');
  assert.equal(await order(h, 'open', '0.003'), '0.01');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 3);
  // Move the long quote so the higher trigger is hit without increasing the largest ask.
  h.binance.setBook('BTCUSDT', { bid: '97999', ask: '98000' });
  for (const quantity of ['0.004', '0.004', '0.002']) await order(h, 'open', quantity);
  assert.equal(rule(h).held, '0.02');
  h.binance.setBook('BTCUSDT', { bid: '96999', ask: '97000' });
  assert.equal(await order(h, 'open', '0.004'), '0.024');
  h.binance.setBook('BTCUSDT', { bid: '98500', ask: '98501' });
  assert.equal(await order(h, 'close', '0.004'), '0.02');
  assert.equal(rule(h).completed, 0);
  h.binance.setBook('BTCUSDT', { bid: '100000', ask: '100001' });
  for (let index = 0; index < 5; index++) await order(h, 'close', '0.004');
  assert.deepEqual([rule(h).id, rule(h).phase, rule(h).completed, rule(h).held], [id, 'ended', 1, '0']);
}));

test('整仓额度随任务保存，发送前仅整仓超限也拒绝加仓，外部改仓转人工', () => fixture(async h => {
  await start(h);
  await order(h, 'open', '0.004');
  await order(h, 'open', '0.004');
  await h.ex.tickNative();
  const job = rule(h).jobId!;
  h.bybit.setBook('BTCUSDT', { bid: '100100', ask: '100101' });
  assert.equal((await settle(h, job)).endCode, 'native_budget');
  assert.equal(h.binance.arrived.place, 2);
  await h.ex.tickNative();
  assert.equal(rule(h).held, '0.008');
  assert.equal(await order(h, 'open', '0.001'), '0.009');
  h.bybit.setBook('BTCUSDT', { bid: '99992', ask: '99993' });
  h.binance.setPosition(SIM_ACCOUNTS.binance, 'BTCUSDT', 'long', '0.012');
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'review');
  assert.equal(h.binance.arrived.place, 3);
}));

test('持续循环在清零后再开，只平不开保留在途成交和原号，重启不再加仓', () => fixture(async h => {
  const id = await start(h, { repeat: true });
  await order(h, 'open', '0.004');
  h.bybit.setBook('BTCUSDT', { bid: '98998', ask: '98999' });
  await order(h, 'close', '0.004');
  assert.deepEqual([rule(h).completed, rule(h).phase], [1, 'waiting']);
  h.bybit.setBook('BTCUSDT', { bid: '99992', ask: '99993' });
  await h.ex.tickNative();
  const request = { requestId: randomUUID(), session: SESSION, closeOnly: true as const };
  h.ex.stopNative(id, request);
  assert.throws(() => h.ex.stopNative(id, { ...request, closeOnly: undefined }), /请求/);
  const job = rule(h).jobId!;
  assert.equal((await settle(h, job)).status, 'completed');
  await h.ex.tickNative();
  h.ex.close(); h.restart(); assert.ok(h.ex.acquire());
  assert.equal(h.ex.stopNative(id, request).closeOnly, true);
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 3);
  h.bybit.setBook('BTCUSDT', { bid: '98998', ask: '98999' });
  assert.equal(await order(h, 'close', '0.004'), '0');
  assert.equal(rule(h).phase, 'ended');
}));

test('三笔拆分为全部后续订单预留最小量，跳档加仓再清仓不产生不可交易零头', () => fixture(async h => {
  for (const venue of [h.binance, h.bybit]) {
    venue.instruments.get('BTCUSDT')!.minQuantity = '0.01';
  }
  h.binance.setBook('BTCUSDT', { bid: '96999', ask: '97000' });
  await start(h, { maxOrderUsdt: '1200' });
  for (const expected of ['0.01', '0.02', '0.03']) assert.equal(await order(h, 'open', '0.01'), expected);
  h.bybit.setBook('BTCUSDT', { bid: '96997', ask: '96998' });
  for (const expected of ['0.02', '0.01', '0']) assert.equal(await order(h, 'close', '0.01'), expected);
  assert.equal(rule(h).phase, 'ended');
}));

test('价格下跌不把原本单笔最多 4 步的仓位扩为不可拆分的 5 步', () => fixture(async h => {
  for (const venue of [h.binance, h.bybit]) venue.instruments.get('BTCUSDT')!.minQuantity = '0.003';
  await start(h, { levels: [{ ...levels[0]!, targetUsdt: '500' }, levels[1]!, levels[2]!] });
  h.binance.setBook('BTCUSDT', { bid: '78999', ask: '79000' });
  h.bybit.setBook('BTCUSDT', { bid: '79992', ask: '79993' });
  assert.equal(await order(h, 'open', '0.004'), '0.004');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.bybit.setBook('BTCUSDT', { bid: '78997', ask: '78998' });
  assert.equal(await order(h, 'close', '0.004'), '0');
}));

test('下限随任务落库，最新买一跌破单笔开仓下限时即使价差更优也不能发首腿', () => fixture(async h => {
  await start(h, { minOrderUsdt: '395' });
  await h.ex.tickNative();
  const id = rule(h).jobId!;
  assert.equal(h.store.db.prepare("SELECT json_extract(json,'$.nativeOpenFloor') AS floor FROM jobs WHERE id=?").get(id)!.floor, '395');
  h.binance.setBook('BTCUSDT', { bid: '98000', ask: '98001' });
  const outcome = await settle(h, id);
  assert.equal(outcome.endCode, 'native_budget', JSON.stringify([outcome.status, outcome.reason, outcome.legs.map(leg => leg.filledBarrels)]));
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
  await h.ex.tickNative();
  assert.deepEqual([rule(h).held, rule(h).phase], ['0', 'waiting']);
}));

test('行情走低仍满足用户开仓下限但跌破交易所最小名义额，不发送首腿', () => fixture(async h => {
  h.binance.instruments.get('BTCUSDT')!.minNotional = '98.9';
  await start(h, { maxOrderUsdt: '101' });
  await h.ex.tickNative();
  const id = rule(h).jobId!;
  h.binance.setBook('BTCUSDT', { bid: '98000', ask: '98001' });
  assert.equal((await settle(h, id)).endCode, 'native_budget');
  assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
}));

test('按各腿买一分别核对交易所最低金额，不把空腿门槛用到多腿', () => fixture(async h => {
  h.bybit.instruments.get('BTCUSDT')!.minNotional = '99.9';
  await start(h, { maxOrderUsdt: '101' });
  assert.equal(await order(h, 'open', '0.001'), '0.001');
}));

test('执行器累计开仓额度不足拒绝加仓后，已有持仓仍可按条件清零', () => fixture(async h => {
  await start(h);
  await order(h, 'open', '0.004');
  await h.ex.tickNative();
  assert.match(rule(h).note, /累计开仓/);
  assert.equal(rule(h).phase, 'holding');
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.bybit.setBook('BTCUSDT', { bid: '98998', ask: '98999' });
  assert.equal(await order(h, 'close', '0.004'), '0');
}, { perJob: '450', totalOpen: '500' }));

test('在途规则已立即停止时，其他窗口切换只平不开收到可回查的拒绝', () => fixture(async h => {
  const id = await start(h);
  await h.ex.tickNative();
  h.ex.stopNative(id, { session: SESSION, requestId: randomUUID() });
  const request = { session: SESSION, requestId: randomUUID(), closeOnly: true as const };
  for (let i = 0; i < 2; i++) assert.throws(() => h.ex.stopNative(id, request), { code: 'native_stopping' });
  const result = await h.ex.tradeRequestReaders.execution.read({ domain: 'execution', operation: 'native-stop', requestId: request.requestId },
    { subject: SESSION, signal: new AbortController().signal });
  assert.equal(result.state, 'rejected');
  assert.equal(rule(h).closeOnly, undefined);
  assert.equal((await settle(h, rule(h).jobId!)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'ended');
}));

test('不足最小金额的尾差不追单，仍能按原阈值清仓', () => fixture(async h => {
  await start(h, { minOrderUsdt: '150', maxOrderUsdt: '1000' });
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.009' });
  await order(h, 'open', '0.01');
  await h.ex.tickNative();
  assert.equal(h.ex.nativeState().jobs.length, 1);
  h.bybit.setBook('BTCUSDT', { bid: '98998', ask: '98999' });
  assert.equal(await order(h, 'close', '0.009'), '0');
}));

test('梯度预览期间动态上下限变化自动重算完成预览，步长变化仍拒绝', () => fixture(async h => {
  const orig = h.binance.instrument.bind(h.binance);
  let reads = 0;
  h.binance.instrument = async (sym, opts) => {
    reads++;
    if (reads === 2) {
      const inst = h.binance.instruments.get(sym)!;
      inst.maxQuantity = '0.003';
      inst.catalogVersion = 'v-dynamic-1';
    }
    return orig(sym, opts);
  };
  const preview = await h.ex.nativePreview(ticket(), SESSION);
  assert.ok('native' in preview.intent);
  assert.equal(preview.intent.native!.quantity, '0.003');
  assert.equal(preview.intent.native!.automation?.ladder?.sizing?.maxQuantity, '0.003');

  let minReads = 0;
  const bnInst = h.binance.instruments.get('BTCUSDT')!;
  bnInst.maxQuantity = '0.002';
  bnInst.minNotional = '5';
  h.binance.instrument = async (sym, opts) => {
    minReads++;
    if (minReads === 2) {
      bnInst.maxQuantity = '0.004';
      bnInst.minNotional = '250';
      bnInst.catalogVersion = 'v-min-notional-2';
    }
    return orig(sym, opts);
  };
  const minPreview = await h.ex.nativePreview(ticket(), SESSION);
  assert.ok('native' in minPreview.intent);
  assert.equal(minPreview.intent.native!.quantity, '0.004');
  assert.equal(minPreview.intent.native!.automation?.ladder?.sizing?.longMinimum, '250');

  let stepReads = 0;
  bnInst.minNotional = '5';
  bnInst.maxQuantity = '100';
  h.binance.instrument = async (sym, opts) => {
    stepReads++;
    if (stepReads === 2) {
      const inst = h.binance.instruments.get(sym)!;
      inst.quantityStep = '0.002';
      inst.catalogVersion = 'v-step-2';
    }
    return orig(sym, opts);
  };
  await assert.rejects(h.ex.nativePreview(ticket(), SESSION), { code: 'native_instrument' });
}));

test('Variational 首腿金额梯度按价差与滑点留出正保护空间并正常开平', () => fixture(async h => {
  const now = () => h.clock.now;
  const variational = new SimulatedVenue('variational', now);
  variational.listInstrument({ ...h.binance.instruments.get('BTCUSDT')!, settleAsset: 'USDC' }, { bid: '98999', ask: '99000' });
  variational.openAccount('VAR2001', { BTCUSDT: 'one-way' });
  h.binance.setBook('BTCUSDT', { bid: '100500', ask: '100501' });
  h.ex.close();
  h.ex = createExecutor({ store: h.store, connectors: [h.binance, variational], now,
    nativeRules: (db, hooks) => createNativeRules(db, { ...hooks, monotonicNow: now }) });
  assert.equal(h.ex.acquire(), true);
  h.ex.registerAccount({ venue: 'variational', environment: 'simulated', accountId: 'VAR2001', accountMode: 'one-way', credentialVersion: 1 });

  const varTicket = {
    ...ticket({ maxOrderUsdt: '1200' }),
    longVenue: 'variational' as const, shortVenue: 'binance' as const,
  };
  const preview = await h.ex.nativePreview(varTicket, SESSION);
  h.ex.startNative(command(preview.id), SESSION);

  h.advance(5_000);
  await h.ex.tickNative();
  const openJobId = rule(h).jobId!;
  assert.ok(Number(h.ex.jobView(openJobId).legs[0]!.priceBound) > 99000,
    `expected Var ladder open priceBound > 99000, got ${h.ex.jobView(openJobId).legs[0]!.priceBound}`);
  assert.equal((await settle(h, openJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'holding');

  variational.setBook('BTCUSDT', { bid: '100000', ask: '100001' });
  h.binance.setBook('BTCUSDT', { bid: '99899', ask: '99900' });
  h.advance(5_000);
  await h.ex.tickNative();
  const closeJobId = rule(h).jobId!;
  assert.ok(Number(h.ex.jobView(closeJobId).legs[0]!.priceBound) < 100000,
    `expected Var ladder close priceBound < 100000, got ${h.ex.jobView(closeJobId).legs[0]!.priceBound}`);
  assert.equal((await settle(h, closeJobId)).status, 'completed');
  await h.ex.tickNative();
  assert.deepEqual([rule(h).phase, rule(h).held], ['ended', '0']);
}));

test('运行中的金额梯度遇到盘口或发送前瞬时失败不锁人工，恢复后继续完成轮次', () => fixture(async h => {
  await start(h);
  await h.ex.tickNative();
  const quoteJob = rule(h).jobId!;
  h.bybit.setBook('BTCUSDT', { complete: false });
  const quoteResult = await settle(h, quoteJob);
  assert.equal(quoteResult.status, 'failed');
  assert.equal(quoteResult.endCode, 'native_quote');
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'waiting');

  h.bybit.setBook('BTCUSDT', { complete: true });
  await h.ex.tickNative();
  const preSendJob = rule(h).jobId!;
  const origPlace = h.binance.place.bind(h.binance);
  h.binance.place = async (account, req, opts) => {
    h.binance.place = origPlace;
    h.advance(60_001);
    return origPlace(account, req, opts);
  };
  const preSendResult = await settle(h, preSendJob);
  assert.equal(preSendResult.status, 'failed');
  assert.equal(preSendResult.endCode, 'native_pre_send');
  assert.equal(h.binance.arrived.place, 0);
  await h.ex.tickNative();
  assert.equal(rule(h).phase, 'waiting');

  assert.equal(await order(h, 'open', '0.004'), '0.004');
  h.bybit.setBook('BTCUSDT', { bid: '98998', ask: '98999' });
  assert.equal(await order(h, 'close', '0.004'), '0');
  assert.equal(rule(h).phase, 'ended');
}));
