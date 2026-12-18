// Oil O3: Binance local chase (post-only orders the executor moves to the best same-side price) and batched leads.
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { ContractError, parseIntent, parsePairIntent } from '../src/contracts.ts';
import { cmp } from '../src/decimal.ts';
import { splitBarrels } from '../src/barrels.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import type { SimulatedVenue } from '../src/sim-venue.ts';
import { SESSION, bindAccounts, createHarness, openIntent, previewAndConfirm, settle, type Harness } from './harness.ts';

const code = (expected: string) => (error: unknown) => error instanceof ContractError && error.code === expected;
type Batches = { count: number; intervalMs: number };
/** Binance lead (local chase by default), Bybit market hedge on CLUSDT. */
const leadIntent = ({ side = 'long', quantity = '1', orderType = 'local-chase', limitPrice, batches, timeoutMs = 60_000 }: { side?: 'long' | 'short'; quantity?: string; orderType?: string; limitPrice?: string; batches?: Batches; timeoutMs?: number } = {}) => ({
  market: 'oil', preset: 'cross-exchange', symbol: 'CLUSDT', action: 'open', timeoutMs,
  legs: [
    { venue: 'binance', side, quantity, orderType, ...(limitPrice ? { limitPrice } : {}) },
    { venue: 'bybit', side: side === 'long' ? 'short' : 'long', quantity, orderType: 'market' },
  ],
  ...(batches ? { batches } : {}),
});
const ordersOf = (venue: SimulatedVenue) => [...venue.orders.values()].filter(order => order.request.symbol === 'CLUSDT');
const lastOrder = (venue: SimulatedVenue) => ordersOf(venue).at(-1)!;
const same = (a: string | null | undefined, b: string) => a != null && cmp(a, b) === 0;
async function withHarness(run: (h: Harness) => Promise<void>, options: Parameters<typeof createHarness>[0] = {}) {
  const h = createHarness(options);
  try { bindAccounts(h.ex); await run(h); } finally { h.dispose(); }
}
async function tick(h: Harness, ms = 1_000) { await h.ex.tick(); h.advance(ms); }

test('意图：本地追价只用于 Binance 首腿、可带追价界限；分批只用于首腿市价或本地追价，总间隔须短于最长执行时间', () => {
  const parsed = parsePairIntent(leadIntent({ limitPrice: '70.10', batches: { count: 3, intervalMs: 5_000 } }));
  assert.equal(parsed.legs[0].orderType, 'local-chase');
  assert.equal(parsed.legs[0].limitPrice, '70.1');
  assert.deepEqual(parsed.batches, { count: 3, intervalMs: 5_000 });
  assert.equal(parsePairIntent(leadIntent({ batches: { count: 1, intervalMs: 0 } })).batches, undefined, '一批等于不分批');
  assert.equal(parsePairIntent(leadIntent()).legs[0].limitPrice, null, '不填界限时用预览的价格保护界限');
  const base = leadIntent();
  assert.throws(() => parseIntent({ ...base, legs: [base.legs[0], { ...base.legs[1], orderType: 'local-chase' }] }), code('chase_unsupported'));
  assert.throws(() => parseIntent({ ...base, legs: [{ ...base.legs[0], venue: 'bybit' }, { ...base.legs[1], venue: 'binance' }] }), code('chase_unsupported'));
  assert.throws(() => parseIntent(leadIntent({ orderType: 'limit', limitPrice: '70', batches: { count: 2, intervalMs: 0 } })), code('batch_unsupported'));
  assert.throws(() => parseIntent(leadIntent({ batches: { count: 3, intervalMs: 30_000 } })), code('batch_timeout'));
  assert.throws(() => parseIntent(leadIntent({ batches: { count: 21, intervalMs: 0 } })), code('invalid_value'));
  assert.throws(() => parseIntent(leadIntent({ batches: { count: 2, intervalMs: 0, extra: 1 } as never })), code('unknown_field'));
});

test('分批：按两腿共同桶数步长均分，余数给前几批；格数少于批数时拒绝', () => {
  const cl = (step: string) => ({ symbol: 'CLUSDT', contractSize: '1', quantityStep: step, minQuantity: step, priceTick: '0.01', minNotional: '5' }) as never;
  assert.deepEqual(splitBarrels('1', 3, [cl('0.01'), cl('0.1')]), ['0.4', '0.3', '0.3']);
  assert.deepEqual(splitBarrels('0.06', 3, [cl('0.01'), cl('0.02')]), ['0.02', '0.02', '0.02']);
  assert.equal(splitBarrels('0.2', 3, [cl('0.01'), cl('0.1')]), null);
});

test('预览：本地追价需要 Binance 支持只挂单；卖出追价有挂单上限并计入名义金额；自填界限不能超出保护界限；分批每批须达最小数量', () => withHarness(async h => {
  const buy = await h.ex.preview(leadIntent(), SESSION);
  assert.equal(buy.legs[0].orderType, 'local-chase');
  assert.ok(buy.notes.some(note => /首腿本地追价/.test(note)));
  await assert.rejects(h.ex.preview(leadIntent({ limitPrice: '80' }), SESSION), code('limit_beyond_bound'));
  const sell = await h.ex.preview(leadIntent({ side: 'short' }), SESSION);
  const ceiling = sell.legs[0].chaseCeiling as string;
  assert.ok(cmp(ceiling, '70.02') > 0 && cmp(ceiling, '70.40') < 0, `卖出上限取卖一加保护基点：${ceiling}`);
  await assert.rejects(h.ex.preview(leadIntent({ side: 'short', limitPrice: '80' }), SESSION), code('limit_beyond_bound'));
  const batched = await h.ex.preview(leadIntent({ batches: { count: 3, intervalMs: 1_000 } }), SESSION);
  assert.deepEqual(batched.batches, ['0.4', '0.3', '0.3']);
  await assert.rejects(h.ex.preview(leadIntent({ quantity: '0.2', batches: { count: 3, intervalMs: 0 } }), SESSION), code('batch_size'));
  assert.equal(h.binance.calls.place + h.bybit.calls.place, 0);
}));

test('名义金额上限：卖出本地追价按挂单上限计入，所以可以使用（原生追价卖出仍拒绝）', async () => {
  await withHarness(async h => {
    const preview = await h.ex.preview(leadIntent({ side: 'short' }), SESSION);
    assert.equal(preview.legs[0].orderType, 'local-chase');
  }, { notionalLimits: { perJob: '1000', totalOpen: '5000' } });
  await withHarness(async h => {
    // 1 CL at the ask is 70.02 USDT, but the ceiling above it is what counts.
    await assert.rejects(h.ex.preview(leadIntent({ side: 'short' }), SESSION), code('notional_job_cap'));
  }, { notionalLimits: { perJob: '70.10', totalOpen: '5000' } });
});

test('本地追价买入：只挂单挂买一，挂单期间的成交先对冲，挂满 2 秒后盘口变了撤单重挂，全部成交后完成', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent());
  await tick(h);
  const first = lastOrder(h.binance);
  assert.deepEqual([first.request.type, first.request.timeInForce, first.status], ['limit', 'gtx', 'new']);
  assert.ok(same(first.request.limitPrice, '70.00'), `挂在买一：${first.request.limitPrice}`);
  h.binance.fillResting(first.request.clientOrderId, '0.5');
  await tick(h);
  // Bybit's minimum quantity (0.1, about 7 USDT) is over the minimum notional with headroom, so no reserve is held.
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.5', '挂单仍在时已对冲成交部分');
  assert.equal(lastOrder(h.binance), first, '对冲期间不改价');
  // The book moves; the order has rested 2 seconds by the next pass, so it is cancelled and posted again at the new bid.
  h.binance.setBook('CLUSDT', { bid: '70.05', ask: '70.07' });
  await tick(h);
  await tick(h);
  assert.equal(first.status, 'canceled');
  const second = lastOrder(h.binance);
  assert.notEqual(second, first);
  assert.ok(same(second.request.limitPrice, '70.05'));
  assert.equal(second.request.quantity, '0.5', '只挂未成交的部分');
  assert.match(second.request.clientOrderId, /-0r1$/);
  h.binance.fillResting(second.request.clientOrderId, '0.5');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(view.reason, null);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'CLUSDT', 'long'), '1');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '1');
}));

test('本地追价界限：买入最高挂到自填界限，盘口再涨也不追；未满 2 秒不改价', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ limitPrice: '70.03' }));
  await tick(h);
  h.binance.setBook('CLUSDT', { bid: '70.20', ask: '70.22' });
  await h.ex.tick();
  assert.equal(ordersOf(h.binance).length, 1, '挂单未满 2 秒');
  h.advance(2_000);
  await tick(h);
  await tick(h);
  const posted = lastOrder(h.binance);
  assert.equal(ordersOf(h.binance).length, 2);
  assert.ok(same(posted.request.limitPrice, '70.03'), `停在界限：${posted.request.limitPrice}`);
  // At the bound already: no further cancel while the book stays above it.
  h.advance(5_000);
  await tick(h);
  assert.equal(ordersOf(h.binance).length, 2);
  h.binance.fillResting(posted.request.clientOrderId, '1');
  assert.equal((await settle(h, jobId)).status, 'completed');
}));

test('本地追价连续 3 次挂单失败即停止追价，未成交时任务失败且不发对冲腿', () => withHarness(async h => {
  h.binance.inject({ operation: 'place', mode: 'reject', times: 3 });
  const { jobId } = await previewAndConfirm(h, leadIntent());
  const view = await settle(h, jobId);
  assert.equal(view.status, 'failed');
  assert.match(view.reason ?? '', /首腿未成交（首腿连续 3 次挂单未成功/);
  assert.equal(h.binance.calls.place, 3);
  assert.equal(h.bybit.calls.place, 0);
}));

test('本地追价截止：撤掉挂单，已成交部分对冲后以完成结束，并写明成交与计划桶数', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ timeoutMs: 30_000 }));
  await tick(h);
  h.binance.fillResting(lastOrder(h.binance).request.clientOrderId, '0.3');
  const view = await settle(h, jobId, { ticks: 60 });
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.match(view.reason ?? '', /两腿各成交 0\.3 桶，计划 1 桶/);
  assert.equal(lastOrder(h.binance).status, 'canceled');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.3');
}));

test('卖出本地追价挂卖一；盘口涨过挂单上限时不追，原挂单保留', () => withHarness(async h => {
  const { preview, jobId } = await previewAndConfirm(h, leadIntent({ side: 'short' }));
  await tick(h);
  const first = lastOrder(h.binance);
  assert.deepEqual([first.request.side, first.request.timeInForce], ['sell', 'gtx']);
  assert.ok(same(first.request.limitPrice, '70.02'));
  h.binance.setBook('CLUSDT', { bid: '71.00', ask: '71.02' });
  h.advance(2_000);
  await tick(h);
  assert.equal(ordersOf(h.binance).length, 1, `新价越过上限 ${preview.legs[0].chaseCeiling} 时不撤不挂`);
  assert.equal(first.status, 'new');
  h.binance.setBook('CLUSDT', { bid: '70.10', ask: '70.12' });
  await tick(h);
  await tick(h);
  const second = lastOrder(h.binance);
  assert.ok(same(second.request.limitPrice, '70.12'));
  h.binance.fillResting(second.request.clientOrderId, '1');
  assert.equal((await settle(h, jobId)).status, 'completed');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'long'), '1');
}));

test('市价分批：每批对冲后等满间隔再发下一批，任务显示当前批次', () => withHarness(async h => {
  const intent = { ...openIntent(), batches: { count: 3, intervalMs: 5_000 } };
  const { preview, jobId } = await previewAndConfirm(h, intent);
  assert.deepEqual(preview.batches, ['0.4', '0.3', '0.3']);
  const sends: number[] = [];
  let seen = 0;
  for (let i = 0; i < 40; i++) {
    await h.ex.tick();
    if (h.binance.calls.place > seen) { seen = h.binance.calls.place; sends.push(h.clock.now); }
    const view = h.ex.jobView(jobId);
    if (view.status !== 'running') break;
    h.advance(1_000);
  }
  const view = h.ex.jobView(jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.deepEqual(ordersOf(h.binance).map(order => order.request.quantity), ['0.4', '0.3', '0.3']);
  assert.deepEqual(ordersOf(h.bybit).map(order => order.request.quantity), ['0.4', '0.3', '0.3']);
  assert.equal(sends.length, 3);
  for (let i = 1; i < sends.length; i++) assert.ok(sends[i]! - sends[i - 1]! >= 5_000, `批次间隔 ${sends[i]! - sends[i - 1]!}`);
  assert.deepEqual(view.batches, { count: 3, current: 3, intervalMs: 5_000 });
}));

test('原油平仓 fit：持有量分不成所请批数时降到能分开的最多批数（最少 1 批），不拒绝；不带 fit 照旧拒绝', () => withHarness(async h => {
  assert.equal((await settle(h, (await previewAndConfirm(h, openIntent())).jobId)).status, 'completed');
  const close = (quantity: string, batches: Record<string, unknown>) => ({ ...openIntent({ action: 'close', quantity: [quantity, quantity] }), batches });
  await assert.rejects(h.ex.preview(close('0.2', { count: 3, intervalMs: 0 }), SESSION), code('batch_size'));
  const two = await h.ex.preview(close('0.2', { count: 3, intervalMs: 0, fit: true }), SESSION);
  assert.deepEqual(two.batches, ['0.1', '0.1']);
  assert.ok(two.notes.includes('持有量分不成 3 批，按能分开的最多 2 批平仓。'), two.notes.join('\n'));
  const one = await h.ex.preview(close('0.1', { count: 3, intervalMs: 0, fit: true }), SESSION);
  assert.equal(one.batches, undefined);
  const { jobId } = await previewAndConfirm(h, close('0.2', { count: 3, intervalMs: 0, fit: true }));
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(view.batches?.count, 2);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'CLUSDT', 'long'), '0.8');
}));

test('本地追价分批：一批挂满成交、对冲跟上后才挂下一批', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ batches: { count: 2, intervalMs: 0 } }));
  await tick(h);
  const first = lastOrder(h.binance);
  assert.equal(first.request.quantity, '0.5');
  assert.equal(h.ex.jobView(jobId).batches?.current, 1);
  h.binance.fillResting(first.request.clientOrderId, '0.5');
  await tick(h);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.5');
  await tick(h);
  const second = lastOrder(h.binance);
  assert.notEqual(second, first);
  assert.equal(second.request.quantity, '0.5');
  assert.equal(h.ex.jobView(jobId).batches?.current, 2);
  h.binance.fillResting(second.request.clientOrderId, '0.5');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '1');
}));

test('后续批次发送前检查不过时等待并写明原因，恢复后继续，不判失败', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, { ...openIntent(), batches: { count: 2, intervalMs: 0 } });
  await tick(h);
  await tick(h);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.5');
  h.binance.setBook('CLUSDT', { ageMs: 120_000 });
  await tick(h);
  await tick(h);
  let view = h.ex.jobView(jobId);
  assert.equal(view.status, 'running');
  assert.match(view.reason ?? '', /^首腿等待发送：/);
  assert.equal(h.binance.calls.place, 1);
  h.binance.setBook('CLUSDT', { ageMs: 0 });
  view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(view.reason, null);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'CLUSDT', 'long'), '1');
}));

test('本地追价中途换进程：撤掉挂单不再新挂，已成交部分对冲后完成', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent());
  await tick(h);
  const first = lastOrder(h.binance);
  h.binance.fillResting(first.request.clientOrderId, '0.4');
  h.clock.now += 61_000; h.restart(); assert.equal(h.ex.acquire(), true);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(first.status, 'canceled');
  assert.equal(ordersOf(h.binance).length, 1, '恢复后首腿不再新挂');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.4');
}));

test('本地追价停止：撤掉挂单，停止后不再补发对冲腿，未对冲的成交转人工处理', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent());
  await tick(h);
  const first = lastOrder(h.binance);
  h.binance.fillResting(first.request.clientOrderId, '0.2');
  await tick(h);
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.2');
  h.binance.fillResting(first.request.clientOrderId, '0.3');
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /已请求停止，不再补发对冲腿/);
  assert.equal(first.status, 'canceled');
  assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short'), '0.2');
}));

/** Same venue, both Binance (step 0.01): CL lead by local chase, BZ hedge. */
const sameChase = (barrels: string) => ({
  market: 'oil', preset: 'same-exchange', action: 'open', timeoutMs: 60_000,
  legs: [{ venue: 'binance', symbol: 'CLUSDT', side: 'long', orderType: 'local-chase', barrels }, { venue: 'binance', symbol: 'BZUSDT', side: 'short', orderType: 'market', barrels }],
});

/** First of two 0.5 CL batches, partially filled, before the hedge has been checked. */
async function partiallyFilledBatch(h: Harness) {
  const { jobId } = await previewAndConfirm(h, leadIntent({ batches: { count: 2, intervalMs: 0 }, timeoutMs: 600_000 }));
  await h.ex.tickJobs();
  const lead = lastOrder(h.binance);
  h.binance.fillResting(lead.request.clientOrderId, '0.2');
  return { jobId, lead };
}

/** A separate SQLite connection only sees the withdrawal once its transaction has committed. */
function recordedWithdrawal(h: Harness, jobId: string) {
  const db = new DatabaseSync(h.file, { readOnly: true });
  try {
    return db.prepare("SELECT json_extract(json, '$.leadWithdraw') AS cause, json_extract(json, '$.reason') AS reason FROM jobs WHERE id = ?")
      .get(jobId) as { cause: string | null; reason: string | null };
  } finally { db.close(); }
}

for (const fault of ['外部委托', '账户读取', '持仓核对'] as const) test(`对冲发送前${fault}受阻：撤首腿前已持久化原因，等待类故障给足宽限`, () => withHarness(async h => {
  const { jobId, lead } = await partiallyFilledBatch(h);
  const cancel = h.binance.cancel.bind(h.binance);
  const attempts: { cause: string | null; reason: string | null; account: string; symbol: string; client: string; remote?: string | null }[] = [];
  h.binance.cancel = (binding, request, options) => {
    attempts.push({ ...recordedWithdrawal(h, jobId), account: binding.accountId, symbol: request.symbol, client: request.clientOrderId, remote: options.remoteId });
    return cancel(binding, request, options);
  };
  if (fault === '外部委托') h.bybit.addForeignOrder(SIM_ACCOUNTS.bybit, 'CLUSDT');
  if (fault === '账户读取') h.bybit.inject({ operation: 'account', mode: 'read-fail', times: 8 });
  if (fault === '持仓核对') h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short', '0.1');
  if (fault !== '外部委托') {
    await h.ex.tickJobs();
    h.advance(h.ex.budgets.unresolvedGraceMs - 1);
    await h.ex.tickJobs();
    assert.match(h.ex.jobView(jobId).reason ?? '', new RegExp(`对冲腿等待${fault}`));
    assert.equal(recordedWithdrawal(h, jobId).cause, null);
    assert.deepEqual([h.binance.calls.cancel, h.bybit.calls.place], [0, 0]);
    h.advance(1);
  }
  await h.ex.tickJobs();
  assert.equal(attempts.length, 1);
  const { account, symbol, client, remote, cause, reason } = attempts[0];
  assert.deepEqual([account, symbol, client, remote], [SIM_ACCOUNTS.binance, 'CLUSDT', lead.request.clientOrderId, lead.remoteId]);
  const failure = fault === '外部委托' ? /对冲腿未发送.*本任务之外的活动委托/ : new RegExp(`对冲腿持续无法发送.*${fault}`);
  assert.match(cause ?? '', failure);
  assert.equal(reason, `正在撤销首腿挂单：${cause}`);
  const view = await settle(h, jobId);
  assert.deepEqual([view.status, view.locked, lead.status, view.batches?.current], ['attention', true, 'canceled', 1]);
  assert.match(view.reason ?? '', failure);
  assert.deepEqual([h.binance.calls.place, h.binance.arrived.cancel, h.bybit.calls.place], [1, 1, 0]);
}));

test('撤首腿回报丢失：查无时保留原挂单待核对，读到终态后才确认已撤', () => withHarness(async h => {
  const { jobId, lead } = await partiallyFilledBatch(h);
  h.bybit.addForeignOrder(SIM_ACCOUNTS.bybit, 'CLUSDT');
  h.binance.inject({ operation: 'cancel', mode: 'lost-response', clientOrderId: lead.request.clientOrderId });
  await h.ex.tickJobs();
  assert.equal(lead.status, 'canceled', '替身交易所已撤单，执行器未收到回报');
  h.binance.inject({ operation: 'query', mode: 'not-found', clientOrderId: lead.request.clientOrderId });
  await h.ex.tickJobs();
  const pending = h.ex.jobView(jobId);
  assert.deepEqual([pending.status, pending.locked, pending.legs[0].operation?.state, pending.legs[0].operation?.remoteId], ['running', true, 'open', lead.remoteId]);
  assert.match(pending.reason ?? '', /正在撤销首腿挂单.*本任务之外的活动委托/);
  assert.equal(pending.legs[0].filledQuantity, '0.2');
  await h.ex.tickJobs();
  const view = h.ex.jobView(jobId);
  assert.deepEqual([view.status, view.locked, view.legs[0].operation?.state], ['attention', true, 'canceled']);
  assert.match(view.reason ?? '', /对冲腿未发送.*本任务之外的活动委托/);
  assert.deepEqual([h.binance.calls.place, h.binance.calls.cancel, h.bybit.calls.place], [1, 1, 0]);
}));

for (const blocked of [false, true]) test(`撤首腿${blocked ? '被发送前守卫持续阻止' : '被交易所持续拒绝'}：按时转人工并保留最初的对冲故障`, () => withHarness(async h => {
  const { jobId, lead } = await partiallyFilledBatch(h);
  h.bybit.addForeignOrder(SIM_ACCOUNTS.bybit, 'CLUSDT');
  if (blocked) {
    // The simulated connector classifies a local beforeSend refusal as not-sent before the matching engine sees it.
    const cancel = h.binance.cancel.bind(h.binance);
    h.binance.cancel = (binding, request, options) => cancel(binding, request, { ...options, beforeSend() {
      options.beforeSend();
      throw new Error('本地账户写入守卫拒绝撤单');
    } });
  } else h.binance.inject({ operation: 'cancel', mode: 'reject', times: 20, clientOrderId: lead.request.clientOrderId });
  const { cancelAttempts, cancelRetryMs, unresolvedGraceMs } = h.ex.budgets;
  const limit = cancelAttempts * cancelRetryMs + (blocked ? unresolvedGraceMs : 0);
  for (let elapsed = 0; elapsed < limit; elapsed += cancelRetryMs) {
    await h.ex.tickJobs();
    const tries = h.binance.calls.cancel;
    h.advance(cancelRetryMs - 1);
    await h.ex.tickJobs();
    assert.deepEqual([h.ex.jobView(jobId).status, h.binance.calls.cancel], ['running', tries], '两次撤单之间至少间隔一个重试周期');
    h.advance(1);
  }
  await h.ex.tickJobs();
  const view = h.ex.jobView(jobId);
  assert.deepEqual([view.status, view.locked, view.legs[0].operation?.state, lead.status], ['attention', true, 'open', 'partially-filled']);
  assert.match(view.reason ?? '', /^撤首腿挂单（对冲腿未发送.*本任务之外的活动委托/);
  assert.match(view.reason ?? '', blocked ? /撤单连续未能发送.*本地账户写入守卫拒绝撤单.*仍在挂单/ : /首腿撤单 2 次仍未确认.*可能仍在挂单/);
  const counted = h.store.db.prepare("SELECT json_extract(json, '$.cancelSent') AS n FROM operations WHERE client_order_id = ?").get(lead.request.clientOrderId)!.n;
  assert.equal(counted, blocked ? 0 : cancelAttempts);
  const triesAtHandoff = h.binance.calls.cancel;
  for (let i = 0; i <= cancelAttempts; i++) {
    h.advance(cancelRetryMs);
    await h.ex.tickJobs();
  }
  const triesAfter = h.binance.calls.cancel;
  assert.ok(triesAfter - triesAtHandoff <= cancelAttempts, '转人工后对重新核实的原挂单至多再尝试有限次数');
  h.advance(2 * cancelRetryMs);
  await h.ex.tickJobs();
  assert.equal(h.binance.calls.cancel, triesAfter);
  assert.deepEqual([h.binance.arrived.cancel, h.binance.calls.place, h.bybit.calls.place], [blocked ? 0 : cancelAttempts, 1, 0]);
}, { budgets: { cancelAttempts: 2, cancelRetryMs: 5_000, unresolvedGraceMs: 5_000 } }));

for (const mode of ['撤后恢复', '当批恰好成交完', '重启接管', '显式停止'] as const) test(`撤首腿期间追加成交（${mode}）：按原单实际成交收尾，禁止重挂和新增批次`, () => withHarness(async h => {
  const { jobId, lead } = await partiallyFilledBatch(h);
  await h.ex.tickJobs(); // The first 0.2 is already hedged when the next fill arrives.
  h.binance.fillResting(lead.request.clientOrderId, '0.1');
  h.bybit.inject({ operation: 'account', mode: 'read-fail', times: 2 });
  h.binance.inject({ operation: 'cancel', mode: 'lost-request', clientOrderId: lead.request.clientOrderId });
  await h.ex.tickJobs();
  h.advance(h.ex.budgets.unresolvedGraceMs);
  await h.ex.tickJobs();
  const { cause } = recordedWithdrawal(h, jobId);
  assert.match(cause ?? '', /对冲腿持续无法发送.*账户读取/);
  assert.deepEqual([h.binance.calls.cancel, h.binance.arrived.cancel, h.bybit.calls.place], [1, 0, 1]);
  if (mode === '重启接管') {
    h.ex.close();
    h.store.close();
    h.restart();
    assert.equal(h.ex.acquire(), true);
    assert.equal(recordedWithdrawal(h, jobId).cause, cause);
    assert.equal(h.ex.jobView(jobId).holdNewSends, true);
  }
  if (mode === '显式停止') h.ex.requestStop(jobId, randomUUID(), SESSION);
  h.binance.setBook('CLUSDT', { bid: '70.05', ask: '70.07' });
  // The fill is later than the executor's last query. Only the cancel report contains its cumulative quantity.
  const fullBatch = mode === '当批恰好成交完';
  const cancel = h.binance.cancel.bind(h.binance);
  h.binance.cancel = (binding, request, options) => cancel(binding, request, { ...options, beforeSend() {
    options.beforeSend();
    h.binance.fillResting(request.clientOrderId, fullBatch ? '0.2' : '0.1');
  } });
  h.advance(h.ex.budgets.cancelRetryMs);
  const view = await settle(h, jobId, { ticks: 8 });
  const filled = fullBatch ? '0.5' : '0.4', stopped = mode === '显式停止';
  const hedgeSizes = stopped ? ['0.2'] : ['0.2', fullBatch ? '0.3' : '0.2'];
  assert.equal(h.binance.calls.place, 1, '撤单后不能重挂首腿或开启下一批');
  assert.deepEqual([view.status, view.locked, view.batches?.current, lead.filled, lead.status],
    [stopped ? 'attention' : 'completed', stopped, 1, filled, fullBatch ? 'filled' : 'canceled']);
  if (stopped) assert.match(view.reason ?? '', /已请求停止，不再补发对冲腿.*未对冲 0\.2 桶/);
  else assert.match(view.reason ?? '', fullBatch ? /该笔首腿挂单已全部成交/ : /已撤销首腿挂单/);
  assert.equal(view.legs[0].operation?.venueStatus, lead.status);
  assert.deepEqual(view.legs.map(leg => leg.filledQuantity), [filled, stopped ? '0.2' : filled]);
  assert.deepEqual([h.binance.position(SIM_ACCOUNTS.binance, 'CLUSDT', 'long'), h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short')], [filled, stopped ? '0.2' : filled]);
  assert.deepEqual([...h.bybit.orders.values()].map(order => [order.request.symbol, order.request.side, order.filled]), hedgeSizes.map(size => ['CLUSDT', 'sell', size]));
  assert.deepEqual([h.binance.calls.cancel, h.binance.arrived.cancel, h.bybit.calls.place], [2, 1, hedgeSizes.length]);
}));

for (const venueStatus of ['expired', 'filled'] as const) test(`撤首腿收到 ${venueStatus} 终态但累计只部分成交：摘要仅说明已停止新增委托`, () => withHarness(async h => {
  const { jobId, lead } = await partiallyFilledBatch(h);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'CLUSDT', 'long', '0.1');
  const cancel = h.binance.cancel.bind(h.binance);
  h.binance.cancel = (binding, request, options) => cancel(binding, request, { ...options, beforeSend() {
    options.beforeSend();
    // The venue closes the order before matching the cancel. Its public report retains the real IDs and cumulative fill.
    h.binance.fillResting(request.clientOrderId, '0.1');
    lead.status = venueStatus;
  } });
  await h.ex.tickJobs();
  const op = h.ex.jobView(jobId).legs[0].operation;
  assert.deepEqual([op?.clientOrderId, op?.remoteId, op?.venueStatus, op?.state, op?.quantity, op?.filledQuantity],
    [lead.request.clientOrderId, lead.remoteId, venueStatus, venueStatus === 'expired' ? 'canceled' : 'filled', '0.5', '0.3']);
  h.bybit.setPosition(SIM_ACCOUNTS.bybit, 'CLUSDT', 'long', '0');
  const view = await settle(h, jobId);
  assert.equal(view.reason, '对冲腿一度无法发送，已停止新增首腿委托；两腿各成交 0.3 桶，计划 1 桶');
  assert.deepEqual([view.status, view.locked, view.batches?.current], ['completed', false, 1]);
  assert.deepEqual([h.binance.position(SIM_ACCOUNTS.binance, 'CLUSDT', 'long'), h.bybit.position(SIM_ACCOUNTS.bybit, 'CLUSDT', 'short')], ['0.3', '0.3']);
  assert.deepEqual([h.binance.calls.place, h.binance.arrived.cancel, h.bybit.calls.place], [1, 1, 1]);
}));

test('首腿挂单期间对冲腿被拒：先撤首腿挂单再转人工，不让后续成交无人对冲', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ quantity: '2' }));
  await tick(h);
  const lead = lastOrder(h.binance);
  h.bybit.inject({ operation: 'place', mode: 'reject' });
  h.binance.fillResting(lead.request.clientOrderId, '0.5');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /对冲腿被交易所拒绝/);
  assert.equal(lead.status, 'canceled', '首腿挂单已撤');
  assert.equal(ordersOf(h.binance).length, 1);
}));

test('首腿挂单期间对冲腿结果超过观察窗仍未知：先撤首腿挂单，撤完再转人工', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ quantity: '2', timeoutMs: 600_000 }));
  await tick(h);
  const lead = lastOrder(h.binance);
  const hedgeId = lead.request.clientOrderId.replace(/-0$/, '-1');
  h.bybit.inject({ operation: 'place', mode: 'lost-response', clientOrderId: hedgeId });
  h.bybit.inject({ operation: 'query', mode: 'read-fail', times: 1_000, clientOrderId: hedgeId });
  h.binance.fillResting(lead.request.clientOrderId, '0.5');
  const view = await settle(h, jobId, { ticks: 80, stepMs: 5_000 });
  assert.equal(view.status, 'attention', JSON.stringify([view.reason, view.legs.map(leg => leg.operation), lead.status]));
  assert.match(view.reason ?? '', /超过观察窗仍无法确认/);
  assert.equal(lead.status, 'canceled', '首腿挂单在转人工前已撤');
}));

test('首腿挂单期间对冲腿未全部成交达上限：先撤首腿挂单再转人工', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ quantity: '2' }));
  await tick(h);
  const lead = lastOrder(h.binance);
  h.bybit.inject({ operation: 'place', mode: 'partial', filled: '0', times: 5 });
  h.binance.fillResting(lead.request.clientOrderId, '0.5');
  const view = await settle(h, jobId, { ticks: 40 });
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /对冲腿已有 5 笔未全部成交/);
  assert.equal(lead.status, 'canceled');
}));

test('首腿挂单期间的零碎成交低于对冲腿最小名义金额时先攒着，够了再对冲；首腿剩余不足最小名义时结束该批', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, sameChase('1'));
  await tick(h);
  const lead = lastOrder(h.binance);
  assert.equal(lead.request.symbol, 'CLUSDT');
  h.binance.fillResting(lead.request.clientOrderId, '0.05');
  await tick(h);
  assert.equal(h.binance.calls.place, 1, '约 3.7 USDT 不发对冲');
  h.binance.fillResting(lead.request.clientOrderId, '0.9');
  await tick(h);
  // BZ steps 0.01: 0.09 at the 74.10 preview bid (about 6.7 USDT) stays unhedged while the lead rests.
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BZUSDT', 'short'), '0.86', '留下最小名义 1.2 倍的余量');
  // 0.05 left (about 3.5 USDT): once the order moves, the batch ends instead of posting an order the venue would refuse.
  h.binance.setBook('CLUSDT', { bid: '70.01', ask: '70.03' });
  h.advance(2_000);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.match(view.reason ?? '', /两腿各成交 0\.95 桶，计划 1 桶/);
  assert.equal(ordersOf(h.binance).length, 1, '剩余不足最小名义金额不再重挂');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BZUSDT', 'short'), '0.95', '首腿结束后余量一并对冲');
}));

test('改价重挂的空档里，攒着的小额成交不拿去对冲，随首腿后续成交一起对冲', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, sameChase('1'));
  await tick(h);
  const first = lastOrder(h.binance);
  h.binance.fillResting(first.request.clientOrderId, '0.05');
  h.binance.setBook('CLUSDT', { bid: '70.01', ask: '70.03' });
  h.advance(2_000);
  await tick(h);
  await tick(h);
  assert.equal(first.status, 'canceled');
  const second = lastOrder(h.binance);
  assert.notEqual(second, first);
  assert.equal(second.request.quantity, '0.95');
  assert.equal(h.binance.calls.place, 2, '空档里没有发对冲单');
  h.binance.fillResting(second.request.clientOrderId, '0.95');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BZUSDT', 'short'), '1');
}));

for (const small of [false, true]) test(`分批首腿等待至截止：${small ? '余量低于最小名义，保留敞口转人工' : '余量够一笔，仅对冲余量'}`, () => withHarness(async h => {
  const intervalMs = 4_000, firstFill = small ? '0.05' : '0.5';
  const { jobId } = await previewAndConfirm(h, { ...sameChase(small ? '0.24' : '1'), batches: { count: 2, intervalMs }, timeoutMs: 30_000 });
  await h.ex.tickJobs();
  const lead = lastOrder(h.binance);
  h.binance.fillResting(lead.request.clientOrderId, firstFill);
  // 0.05 out of 0.12 leaves a CL remainder too small to repost. Both scenarios can now advance to the next batch.
  h.binance.setBook('CLUSDT', { bid: '70.05', ask: '70.07' });
  h.advance(h.ex.budgets.chaseRepriceMs);
  await h.ex.tickJobs();
  await h.ex.tickJobs();
  assert.equal(lead.status, small ? 'canceled' : 'filled');
  h.binance.setBook('CLUSDT', { ageMs: 120_000 });
  h.advance(intervalMs);
  await h.ex.tickJobs();
  const deadline = h.ex.jobView(jobId).deadlineAt;
  h.advance(deadline - h.clock.now - 1);
  await h.ex.tickJobs();
  const waiting = h.ex.jobView(jobId);
  assert.match(waiting.reason ?? '', /首腿等待发送.*盘口已过期/);
  assert.deepEqual([waiting.status, waiting.batches?.current, h.binance.calls.place, waiting.legs[1].filledQuantity],
    ['running', 1, small ? 1 : 2, small ? '0' : '0.41']);
  h.advance(1);
  const view = await settle(h, jobId);
  assert.equal(view.status, small ? 'attention' : 'completed', view.reason ?? '');
  assert.equal(view.locked, small);
  if (small) assert.match(view.reason ?? '', /首腿结束后未对冲 0\.05.*低于Binance最小名义金额 5.*只减仓/);
  const hedges = small ? [] : ['0.41', '0.09'];
  assert.deepEqual([...h.binance.orders.values()].map(order => [order.request.symbol, order.request.quantity, order.filled]),
    [['CLUSDT', small ? '0.12' : '0.5', firstFill], ...hedges.map(size => ['BZUSDT', size, size])]);
  assert.deepEqual([view.legs[0].filledQuantity, view.legs[1].filledQuantity, view.batches?.current, h.binance.calls.place],
    [firstFill, small ? '0' : firstFill, 1, 1 + hedges.length]);
}));

test('首腿结束时未对冲量低于最小名义金额：不发必被拒的对冲单，写明原因转人工', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, { ...sameChase('1'), timeoutMs: 30_000 });
  await tick(h);
  const lead = lastOrder(h.binance);
  h.binance.fillResting(lead.request.clientOrderId, '0.05');
  const view = await settle(h, jobId, { ticks: 60 });
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /首腿结束后未对冲 0\.05.*低于Binance最小名义金额 5.*只减仓/);
  assert.equal(lead.status, 'canceled');
  assert.equal(h.binance.calls.place, 1, '没有发对冲单');
}));

test('限价首腿挂单期间的小额成交同样留余量，不发会被拒的对冲单', () => withHarness(async h => {
  const intent = sameChase('1');
  const { jobId } = await previewAndConfirm(h, { ...intent, legs: [{ ...intent.legs[0], orderType: 'limit', limitPrice: '69.00' }, intent.legs[1]] });
  await tick(h);
  const lead = lastOrder(h.binance);
  assert.equal(lead.status, 'new');
  h.binance.fillResting(lead.request.clientOrderId, '0.05');
  await tick(h);
  assert.equal(h.binance.calls.place, 1, '约 3.7 USDT 不发对冲');
  h.binance.fillResting(lead.request.clientOrderId, '0.95');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BZUSDT', 'short'), '1');
}));

test('留余量时请求停止：撤掉挂单，余量不再补发对冲，写明未对冲桶数转人工', () => withHarness(async h => {
  const { preview, jobId } = await previewAndConfirm(h, sameChase('1'));
  assert.ok(preview.notes.some(note => /首腿挂单期间留约 6 USDT 的成交不对冲.*请求停止，这部分转人工/.test(note)), '预览提示余量');
  await tick(h);
  const lead = lastOrder(h.binance);
  h.binance.fillResting(lead.request.clientOrderId, '0.5');
  await tick(h);
  assert.equal(h.binance.position(SIM_ACCOUNTS.binance, 'BZUSDT', 'short'), '0.41');
  h.ex.requestStop(jobId, randomUUID(), SESSION);
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /已请求停止，不再补发对冲腿.*未对冲 0\.09 桶/);
  assert.equal(lead.status, 'canceled');
}));

test('预览放行的小额任务（名义在最小值 1–1.2 倍之间）零成交改价后照常重挂，不提前结束', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, sameChase('0.08'));
  await tick(h);
  const first = lastOrder(h.binance);
  h.binance.setBook('CLUSDT', { bid: '70.01', ask: '70.03' });
  h.advance(2_000);
  await tick(h);
  await tick(h);
  assert.equal(first.status, 'canceled');
  const second = lastOrder(h.binance);
  assert.notEqual(second, first);
  assert.equal(second.request.quantity, '0.08');
  h.binance.fillResting(second.request.clientOrderId, '0.08');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'completed', view.reason ?? '');
}));

test('首腿挂单期间对冲腿委托达到上限：先撤首腿挂单再转人工', () => withHarness(async h => {
  const { jobId } = await previewAndConfirm(h, leadIntent({ quantity: '2' }));
  await tick(h);
  const lead = lastOrder(h.binance);
  for (let i = 0; i < 3; i++) { h.binance.fillResting(lead.request.clientOrderId, '0.3'); await tick(h); }
  assert.equal(ordersOf(h.bybit).length, 3);
  h.binance.fillResting(lead.request.clientOrderId, '0.3');
  const view = await settle(h, jobId);
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /对冲腿已有 3 笔委托/);
  assert.equal(lead.status, 'canceled', '首腿挂单在转人工前已撤');
}, { budgets: { chaseOrderLimit: 3 } }));

test('预算：首腿与对冲腿委托序号最多三位，追价参数在启动时校验', () => {
  for (const budgets of [{ chaseOrderLimit: 1_000 }, { chaseOrderLimit: 0 }, { chaseFailureLimit: 0 }, { chaseRepriceMs: 100 }]) {
    assert.throws(() => createHarness({ budgets }), code('budget'), JSON.stringify(budgets));
  }
});

test('P1-3 对冲腿追价超时后撤单连续 not-sent 超限时，在 deadlineAt 前主动升级 attention（并先撤在挂首腿）', () => withHarness(async h => {
  const base = sameChase('2');
  const intent = {
    ...base,
    timeoutMs: 600_000,
    legs: [
      base.legs[0],
      { ...base.legs[1], orderType: 'local-chase' as const, chaseTimeoutMs: 3_000 },
    ],
  };
  const { jobId } = await previewAndConfirm(h, intent);
  await tick(h);
  const lead = lastOrder(h.binance);
  assert.equal(lead.status, 'new');
  // 首腿部分成交触发对冲腿（Binance BZUSDT）post-only 挂单
  h.binance.fillResting(lead.request.clientOrderId, '1');
  await tick(h);
  const hedge = [...h.binance.orders.values()].find(o => o.request.symbol === 'BZUSDT')!;
  assert.ok(hedge, '应已发出 BZUSDT 追价对冲挂单');
  assert.equal(hedge.status, 'new');

  // 对冲腿追价超时，仅对冲单撤单连续 not-sent（首腿挂单仍可正常撤销）
  h.binance.inject({ operation: 'cancel', mode: 'not-sent', times: 50, clientOrderId: hedge.request.clientOrderId });
  h.advance(3_000);
  await tick(h);
  assert.equal(h.ex.jobView(jobId).status, 'running');

  // 推进超过 notSentLimit（cancelAttempts*cancelRetryMs + unresolvedGraceMs = 3*1000 + 2000 = 5000ms），仍远早于 deadlineAt(600s)
  for (let i = 0; i < 8; i++) {
    h.advance(1_000);
    await tick(h);
  }
  const view = h.ex.jobView(jobId);
  assert.ok(h.clock.now < view.deadlineAt, '应在 deadlineAt 之前升级');
  assert.equal(view.status, 'attention');
  assert.match(view.reason ?? '', /对冲腿追价挂单撤单连续未能发送/);
  assert.equal(lead.status, 'canceled', '升级时已先撤销在挂首腿');
}, { budgets: { cancelAttempts: 3, cancelRetryMs: 1_000, unresolvedGraceMs: 2_000 } }));
