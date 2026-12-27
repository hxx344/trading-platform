// 熔断闸门在共用接线层的行为：双腿与原生跨所、除息套利、Apyx、Bitget KORU 和 CrossEx 平台检查。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { ContractError } from '../src/contracts.ts';
import { createExecutor } from '../src/executor.ts';
import type { NativeTicket } from '../src/native-contracts.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { wireL205Arbiter, type L205WiringSources } from '../src/service/l205-wiring.ts';
import type { OpenGate } from '../src/service/loss-breaker.ts';
import { createSimulatedVenues, SIM_BINDINGS } from '../src/simulation.ts';
import { openStore } from '../src/store.ts';
import { bindAccounts, createHarness, openIntent, SESSION, settle, START } from './harness.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const BLOCKS = {
  open: { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓' },
  unknown: { code: 'loss_breaker_unknown', message: '当日亏损熔断状态无法读取，已暂停新开仓' },
} as const;
const refused = (block: { code: string; message: string } = BLOCKS.open) => (error: unknown) =>
  error instanceof ContractError && error.status === 409 && error.code === block.code && error.message === block.message;
const confirmBody = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });

const NO_SOURCES: L205WiringSources = {
  executorDb: () => undefined, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => SIM_BINDINGS[0],
  apyx: () => undefined, exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
};

function executorDb(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE accounts (account_key TEXT PRIMARY KEY, venue TEXT NOT NULL, environment TEXT NOT NULL, account_id TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

type Wired = ReturnType<typeof wireL205Arbiter>;
/** gate 缺省时不传 openGate，用来核对旧行为。 */
async function wired(run: (w: Wired) => void | Promise<void>, gate?: OpenGate): Promise<void> {
  await withTempDir('tp-breaker-', async dir => {
    const db = executorDb();
    const w = wireL205Arbiter({ ...NO_SOURCES, executorDb: () => db }, { dir, log() {}, ...(gate ? { openGate: gate } : {}) });
    try { await run(w); } finally { w.close(); db.close(); }
  });
}

async function twoLegs(run: (c: {
  ex: ReturnType<typeof createExecutor>;
  venues: ReturnType<typeof createSimulatedVenues>;
  clock: { now: number };
  settle(jobId: string): Promise<string>;
}) => Promise<void>, gate?: OpenGate): Promise<void> {
  await withTempDir('tp-breaker-', async dir => {
    const clock = { now: START };
    const now = () => clock.now;
    const venues = createSimulatedVenues(now);
    const store = openStore(join(dir, 'executor.sqlite'));
    const w = wireL205Arbiter({ ...NO_SOURCES, executorDb: () => store.db }, { dir, now, ...(gate ? { openGate: gate } : {}) });
    const ex = createExecutor({
      store, connectors: [venues.binance, venues.bybit], now, budgets: { previewTtlMs: 120_000 },
      checkExternalConflict: w.checkExternalExecutorConflict,
    });
    assert.equal(ex.acquire(), true);
    bindAccounts(ex);
    try {
      await run({ ex, venues, clock, async settle(jobId) {
        for (let i = 0; i < 30; i++) {
          await ex.tick();
          const { status } = ex.jobView(jobId);
          if (['completed', 'failed', 'stopped', 'attention'].includes(status)) return status;
          clock.now += 1_000;
          ex.acquire();
        }
        return ex.jobView(jobId).status;
      } });
    } finally { ex.close(); w.close(); store.close(); }
  });
}

test('双腿：熔断拦下新的开仓预览和确认，已受理任务的后续批次与对冲做完，平仓照常', async () => {
  let block: ReturnType<OpenGate> = null;
  await twoLegs(async ({ ex, clock, settle: finish }) => {
    const accepted = await ex.preview({ ...openIntent({ quantity: ['2', '2'] }), batches: { count: 2, intervalMs: 0 } }, SESSION);
    const job = ex.confirm(confirmBody(accepted.id), SESSION).job;
    block = BLOCKS.open;
    assert.equal(await finish(job.id), 'completed', '受理后触发熔断，剩余批次和对冲仍按原计划做完');
    assert.deepEqual(ex.jobView(job.id).legs.map(leg => Number(leg.filledQuantity)), [2, 2]);

    await assert.rejects(ex.preview(openIntent(), SESSION), refused());
    block = null;
    const pending = await ex.preview(openIntent(), SESSION);
    block = BLOCKS.unknown;
    assert.throws(() => ex.confirm(confirmBody(pending.id), SESSION), refused(BLOCKS.unknown), '预览后触发熔断，确认时拒绝');

    block = BLOCKS.open;
    clock.now += 1_000;
    const close = await ex.preview(openIntent({ action: 'close', quantity: ['2', '2'] }), SESSION);
    const closing = ex.confirm(confirmBody(close.id), SESSION).job;
    assert.equal(await finish(closing.id), 'completed');
  }, () => block);
});

test('不传 openGate：双腿开仓、平台检查和各配额接口与原来一致', async () => {
  await twoLegs(async ({ ex, settle: finish }) => {
    const plan = await ex.preview(openIntent(), SESSION);
    assert.equal(await finish(ex.confirm(confirmBody(plan.id), SESSION).job.id), 'completed');
  });
  await wired(w => {
    const leg = { venue: 'binance' as const, uid: '1001', symbol: 'KORUUSDT', notionalUsd: '100' };
    assert.equal(w.exdivBitgetKoruQuotaCheck(leg).blocked, false);
    assert.equal(w.exdivBitgetKoruReserveQuota({ ...leg, key: 'a' }).blocked, false);
    assert.equal(w.exdivBitgetKoruReserveQuotaGroup({ key: 'b', moduleNotionalUsd: '100', legs: [leg] }).blocked, false);
    assert.doesNotThrow(() => w.exdivQuotaCheck({ action: 'open', stage: 'preview', moduleNotionalUsd: 0, legs: [] }));
    assert.doesNotThrow(() => w.checkExternalNativeConflict('BTCUSDT', ['binance'], 'open'));
    assert.doesNotThrow(() => w.crossExCheck({ action: 'open', uid: '42', venues: ['GATE', 'BINANCE'], symbol: 'KORUUSDT', notionalUsd: null, reserve: false }));
  });
});

test('除息套利：新开仓的预览和确认都拦，名义额为零也不漏，平仓放行', async () => {
  for (const block of Object.values(BLOCKS)) await wired(w => {
    const legs = [{ venue: 'binance' as const, accountKey: 'binance:mainnet:1001', symbol: 'KORUUSDT', notionalUsd: 100 }];
    for (const stage of ['preview', 'confirm'] as const) for (const moduleNotionalUsd of [100, 0]) {
      assert.throws(() => w.exdivQuotaCheck({ action: 'open', stage, moduleNotionalUsd, legs }), refused(block));
      assert.doesNotThrow(() => w.exdivQuotaCheck({ action: 'close', stage, moduleNotionalUsd, legs }));
    }
  }, () => block);
});

test('Apyx：发单前预留开仓额度被拦并返回原因，会话激活照常，已有持仓可以继续自动退出', async () => {
  let block: ReturnType<OpenGate> = BLOCKS.open;
  await wired(w => {
    const coord = createApyxL205Coordinator({ platformConflictCheck: w.apyxPlatformConflictCheck, platformQuotaCheck: w.apyxPlatformQuotaCheck });
    const account = 'binance:mainnet:1001:portfolio-margin';
    const open = () => coord.reserveOpenQuota({ accountKey: account, notionalUsd: 100, reason: 'cow buy' });
    const denied = open();
    assert.equal(denied.ok, false);
    assert.equal(!denied.ok && denied.reason, BLOCKS.open.message);
    const active = coord.beginActivation('cow', account, undefined, 100);
    assert.equal(active.ok, true, '激活不预留额度，不能因熔断让持仓失去看护');
    if (active.ok) coord.releaseActivation('cow', active.token);
    block = null;
    const allowed = open();
    assert.equal(allowed.ok, true);
    if (allowed.ok) allowed.release?.();
  }, () => block);
});

test('Bitget KORU 平台额度：新开仓返回熔断原因，补腿仍预留额度，已受理任务续期不受影响', async () => {
  let block: ReturnType<OpenGate> = null;
  await wired(w => {
    const leg = { venue: 'binance' as const, uid: '1001', symbol: 'KORUUSDT', notionalUsd: '100' };
    const group = { moduleNotionalUsd: '100', legs: [leg] };
    assert.equal(w.exdivBitgetKoruReserveQuotaGroup({ key: 'accepted', ...group }).blocked, false);
    block = BLOCKS.open;
    const reason = { blocked: true, reason: BLOCKS.open.message };
    assert.deepEqual(w.exdivBitgetKoruQuotaCheck(leg), reason, '缺省用途按新开仓处理');
    assert.deepEqual(w.exdivBitgetKoruReserveQuota({ ...leg, key: 'a', purpose: 'new-risk' }), reason);
    assert.deepEqual(w.exdivBitgetKoruReserveQuotaGroup({ key: 'b', purpose: 'new-risk', ...group }), reason);
    assert.equal(w.exdivBitgetKoruQuotaCheck({ ...leg, purpose: 'hedge' }).blocked, false);
    assert.equal(w.exdivBitgetKoruReserveQuota({ ...leg, key: 'c', purpose: 'hedge' }).blocked, false);
    assert.equal(w.exdivBitgetKoruReserveQuotaGroup({ key: 'd', purpose: 'hedge', ...group }).blocked, false);
    assert.equal(w.exdivBitgetKoruRenewQuota({ key: 'accepted' }), true);
    assert.equal(w.exdivBitgetKoruConflictCheck({ venue: 'binance', uid: '1001', symbols: ['KORUUSDT'] }).blocked, false);
  }, () => block);
});

test('CrossEx 平台检查：新开仓含无名义额的继续执行都拦，对冲补腿和平仓放行', async () => {
  await wired(w => {
    const input = { uid: '42', venues: ['GATE', 'BINANCE'] as const, symbol: 'KORUUSDT', reserve: false };
    for (const notionalUsd of [null, 100]) {
      assert.throws(() => w.crossExCheck({ ...input, action: 'open', notionalUsd }), refused());
      assert.throws(() => w.crossExCheck({ ...input, action: 'open', purpose: 'new-risk', notionalUsd }), refused());
      assert.doesNotThrow(() => w.crossExCheck({ ...input, action: 'open', purpose: 'hedge', notionalUsd }));
      assert.doesNotThrow(() => w.crossExCheck({ ...input, action: 'close', notionalUsd }));
    }
  }, () => BLOCKS.open);
});

test('原生跨所自动规则：熔断期间不开仓也不转人工，解除后按新盘口判断；持仓时照常平仓', async () => {
  const manual: NativeTicket = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 };
  const auto = { ...manual, automation: { openPercent: '1', closePercent: '0.2', rounds: 1, maxLegUsdt: '1100' } };
  const { symbol } = manual;
  let block: ReturnType<OpenGate> = null;
  const h = createHarness({ nativeSpread: true });
  await withTempDir('tp-breaker-', async dir => {
    const w = wireL205Arbiter({ ...NO_SOURCES, executorDb: () => h.store.db }, { dir, now: () => h.clock.now, openGate: () => block });
    const books = (rich: boolean) => {
      h.binance.setBook(symbol, rich ? { bid: '99990', ask: '100000' } : { bid: '100000', ask: '100010' });
      h.bybit.setBook(symbol, rich ? { bid: '101100', ask: '101110' } : { bid: '100000', ask: '100010' });
    };
    try {
      bindAccounts(h.ex);
      h.ex.close();
      h.ex = createExecutor({
        store: h.store, connectors: [h.binance, h.bybit], now: () => h.clock.now, nativeRules: createNativeRules,
        checkExternalNativeConflict: w.checkExternalNativeConflict,
      });
      assert.equal(h.ex.acquire(), true);
      const rule = (id: string) => h.ex.nativeState().rules.find(r => r.id === id)!;
      const step = async (rich: boolean) => { h.advance(5_000); books(rich); await h.ex.tickNative(); };
      books(true);
      const plan = await h.ex.nativePreview(auto, SESSION);
      h.ex.startNative(confirmBody(plan.id), SESSION);
      block = BLOCKS.open;
      for (let i = 0; i < 4; i++) {
        await step(true);
        assert.deepEqual([rule(plan.id).phase, rule(plan.id).jobId ?? null], ['waiting', null]);
      }
      assert.equal(rule(plan.id).note, BLOCKS.open.message);
      await assert.rejects(h.ex.nativePreview(manual, SESSION), refused());

      block = null;
      await step(false);
      assert.equal(rule(plan.id).jobId ?? null, null, '解除后价差已消失，不补发');
      await step(true);
      for (let i = 0; i < 3 && !rule(plan.id).jobId; i++) await step(true);
      assert.equal((await settle(h, rule(plan.id).jobId!)).status, 'completed');
      await h.ex.tickNative();
      assert.equal(rule(plan.id).phase, 'holding');

      block = BLOCKS.unknown;
      for (let i = 0; i < 3 && rule(plan.id).phase === 'holding'; i++) await step(false);
      assert.equal(rule(plan.id).phase, 'working', '熔断不影响自动平仓');
    } finally { w.close(); h.ex.close(); h.dispose(); }
  });
});
