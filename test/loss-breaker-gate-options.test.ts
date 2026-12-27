// 期权开仓的熔断闸门：无对冲开仓、定时开仓、询价发起与执行，含等待期间触发；平仓、撤询价和永续对冲不受影响。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createOptionsClient } from '../src/options/client.ts';
import { createOptionsEngine, type AutoOpenSettings } from '../src/options/engine.ts';
import { createOptionMarket } from '../src/options/market.ts';
import { openOptionsStore } from '../src/options/store.ts';
import { DEFAULT_ESTIMATES, type StrategyMode } from '../src/options/strategy.ts';
import type { OpenGate } from '../src/service/loss-breaker.ts';
import { withTempDir } from './helpers/temp-dir.ts';
import { FakeOptions, FRIDAY, UID } from './options-fake.ts';

const OPEN = { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓' } as const;
const UNKNOWN = { code: 'loss_breaker_unknown', message: '当日亏损熔断状态无法读取，已暂停新开仓' } as const;
const refused = (block: { code: string }) => (error: unknown) => error instanceof ContractError && error.status === 409 && error.code === block.code;
const WINDOW = Date.UTC(2026, 10, 13, 21) + 5_000;

type Engine = ReturnType<typeof createOptionsEngine>;
interface Rig {
  fake: FakeOptions; market: ReturnType<typeof createOptionMarket>; engine: Engine; gate: { block: ReturnType<OpenGate> };
  /** 在请求发往交易所前执行，用来模拟等待期间触发。 */
  hooks: { before?: (path: string, body: string) => void };
  open(requestId: string): Promise<string>; finished(id: string): Promise<string>; sent(path: string): number;
}

async function rig(run: (r: Rig) => Promise<void>, { mode = 'iron_condor', base = FRIDAY, autoOpen, gated = true }: { mode?: StrategyMode; base?: number; autoOpen?: AutoOpenSettings; gated?: boolean } = {}): Promise<void> {
  await withTempDir('tp-breaker-options-', async dir => {
    const started = Date.now();
    const now = () => base + (Date.now() - started);
    const fake = new FakeOptions(now);
    if (mode === 'trend_m50') fake.permissions = { ContractTrade: ['Order', 'Position'], Derivatives: [], Wallet: [], Spot: [], Options: ['OptionsTrade'] };
    const hooks: Rig['hooks'] = {}, gate: Rig['gate'] = { block: null };
    const client = createOptionsClient({ credentials: { apiKey: 'options-test-key', apiSecret: 'options-test-secret' }, fetchImpl: async (url, init) => {
      hooks.before?.(new URL(String(url)).pathname, typeof init?.body === 'string' ? init.body : '');
      return fake.fetch(url, init);
    } });
    const store = openOptionsStore(join(dir, 'options.sqlite'));
    const market = createOptionMarket(client, { now });
    const engine = createOptionsEngine({
      client, market, store, uid: UID, now, notify() {}, log() {},
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)), pollMs: 20, sampleMs: 40,
      ...(gated ? { openGate: () => gate.block } : {}),
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '1', strategyMode: mode, orderTimeoutMs: 5_000, estimates: DEFAULT_ESTIMATES, ...(autoOpen ? { autoOpen } : {}) },
    });
    try {
      await run({
        fake, market, engine, gate, hooks,
        async open(requestId) {
          const plan = await engine.createPlan({ operation: 'open' });
          return (await engine.startTask({ planId: plan.planId, requestId, confirmLive: true })).taskId;
        },
        async finished(id) {
          for (let i = 0; i < 800; i++) {
            const { status } = engine.state().tasks[id]!;
            if (['completed', 'partial', 'stopped', 'failed', 'recovery_needed'].includes(status)) return status;
            await new Promise(resolve => setTimeout(resolve, 10));
          }
          throw new Error('等待超时');
        },
        sent: path => fake.calls.filter(call => call.path === path).length,
      });
    } finally { await engine.close(); store.close(); }
  });
}

test('无对冲开仓：受理时和读取行情后各查一次，拒绝后不建任务不发单；平仓照常', () => rig(async r => {
  r.gate.block = OPEN;
  await assert.rejects(r.open('gate-open-0001'), refused(OPEN));
  r.gate.block = null;
  const plan = await r.engine.createPlan({ operation: 'open' });
  r.hooks.before = () => { r.gate.block = UNKNOWN; };
  await assert.rejects(r.engine.startTask({ planId: plan.planId, requestId: 'gate-open-0002', confirmLive: true }), refused(UNKNOWN), '受理后读取期间触发');
  assert.deepEqual([r.fake.creates, Object.keys(r.engine.state().tasks).length], [0, 0]);

  delete r.hooks.before;
  r.gate.block = null;
  assert.equal(await r.finished(await r.open('gate-open-0003')), 'completed');
  r.gate.block = OPEN;
  const close = await r.engine.createPlan({ operation: 'close' });
  const closing = await r.engine.startTask({ planId: close.planId, requestId: 'gate-close-001', confirmLive: true });
  assert.equal(await r.finished(closing.taskId), 'completed');
  assert.equal(r.fake.positions.size, 0);
}));

test('已受理的开仓任务和同一请求的重放不受随后触发的熔断影响', () => rig(async r => {
  const plan = await r.engine.createPlan({ operation: 'open' });
  const request = { planId: plan.planId, requestId: 'gate-replay-01', confirmLive: true };
  const started = await r.engine.startTask(request);
  r.gate.block = OPEN;
  assert.equal((await r.engine.startTask(request)).taskId, started.taskId);
  assert.equal(await r.finished(started.taskId), 'completed');
}));

test('M50 首腿成交后触发熔断，永续对冲照常完成', () => rig(async r => {
  await r.market.refresh();
  await r.engine.trendTick();
  r.hooks.before = (path, body) => { if (path === '/v5/order/create' && body.includes('option')) r.gate.block = OPEN; };
  const plan = await r.engine.createPlan({ operation: 'open', mode: 'trend_m50', hedgeRatioPct: 50 });
  const { taskId } = await r.engine.startTask({ planId: plan.planId, requestId: 'gate-m50-0001', confirmLive: true });
  assert.equal(await r.finished(taskId), 'completed');
  assert.equal(r.gate.block, OPEN);
  assert.equal(r.fake.perpCreates.length, 1);
}, { mode: 'trend_m50' }));

test('定时开仓：熔断期间记录原因不下单，窗口内解除后按新计划开仓一次', () => rig(async r => {
  r.gate.block = OPEN;
  for (let i = 0; i < 3; i++) await r.engine.autoOpenTick();
  assert.deepEqual([r.fake.creates, Object.keys(r.engine.state().tasks).length], [0, 0]);
  assert.match(r.engine.state().schedule.lastError ?? '', /当日亏损熔断/);
  assert.equal(r.engine.state().schedule.lastOpenWeek, null);
  r.gate.block = null;
  await r.engine.autoOpenTick();
  await r.engine.autoOpenTick();
  const tasks = Object.values(r.engine.state().tasks);
  assert.equal(tasks.length, 1);
  assert.equal(await r.finished(tasks[0]!.id), 'completed');
}, { base: WINDOW, autoOpen: { enabled: true, hourUtc: 21, minuteUtc: 0, windowSeconds: 60 } }));

test('询价发起：开始时和读取期间触发都不向做市商发送', () => rig(async r => {
  r.gate.block = OPEN;
  await assert.rejects(r.engine.createRfq({ requestId: 'gate-rfq-0001', confirmLive: true }), refused(OPEN));
  r.gate.block = null;
  r.hooks.before = () => { r.gate.block = OPEN; };
  await assert.rejects(r.engine.createRfq({ requestId: 'gate-rfq-0002', confirmLive: true }), refused(OPEN));
  assert.equal(r.sent('/v5/rfq/create-rfq'), 0);
}));

test('询价执行：等待报价和临发前触发都不成交，询价保持可用，仍可撤销', () => rig(async r => {
  const { rfqId } = await r.engine.createRfq({ requestId: 'gate-rfq-0003', confirmLive: true });
  const quoteId = r.fake.addQuote();
  const execute = () => r.engine.executeQuote({ rfqId: rfqId!, quoteId, confirmLive: true });
  r.gate.block = OPEN;
  await assert.rejects(execute(), refused(OPEN));
  assert.equal(r.engine.state().rfq!.selectedQuoteId, null);

  // 前几次检查通过，发送回调里才读到熔断。
  let reads = 0, last = Infinity;
  Object.defineProperty(r.gate, 'block', { configurable: true, get: () => (++reads >= last ? OPEN : null) });
  r.hooks.before = path => { if (path === '/v5/rfq/execute-quote') assert.fail('不应发送'); };
  let result: Awaited<ReturnType<typeof execute>> | undefined;
  for (last = 1; last < 12 && !result; last++) {
    reads = 0;
    try { result = await execute(); } catch (error) { assert.ok(refused(OPEN)(error), String(error)); }
  }
  assert.equal(result?.status, 'Active', '发送回调中的检查拦下，询价恢复可用');
  assert.match(r.engine.state().rfq!.error ?? '', /当日亏损熔断/);
  assert.equal(r.engine.state().rfq!.selectedQuoteId, null);
  assert.equal(r.fake.positions.size, 0);

  delete r.hooks.before;
  Object.defineProperty(r.gate, 'block', { value: OPEN, writable: true });
  await r.engine.cancelRfq({ rfqId: rfqId! });
  assert.equal(r.fake.rfq!.status, 'Canceled');
}));

test('不传 openGate 时期权开仓与询价不变', () => rig(async r => {
  r.gate.block = OPEN;
  const created = await r.engine.createRfq({ requestId: 'gate-rfq-0004', confirmLive: true });
  const executed = await r.engine.executeQuote({ rfqId: created.rfqId!, quoteId: r.fake.addQuote(), confirmLive: true });
  assert.ok(['PendingFill', 'Filled'].includes(executed.status));
}, { gated: false }));
