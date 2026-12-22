// OKX 原生 3× EWY Maker + 1× KORU Taker R3 执行状态机与全量故障注入测试（全离线，零实盘请求）：
// - 正常多批 3× EWY Maker + 1× KORU Taker 开仓 + 单向/双向 reduceOnly 分批与一键全平；
// - Post-Only cancelSource=31 拒单有界追价重挂与超限零敞口停止；
// - 首腿部分成交撤余 + L234 orders-pending 短暂滞留有界重试通过，以及持续滞留转 attention；
// - 首腿已成交但缺新鲜指数价（fail-closed 不降级 mid）或 KORU 对冲受阻/IOC 部分成交/non_ioc -> 停发续批、标 attention、告警；
// - 超时/5xx/uncertain 绝不重发 -> 原 clOrdId 核单（验证 L039/L093 160s + 3 次 + 10s 间隔门槛）与多页 fills/重复 tradeId 去重；
// - 进程重启恢复（prepared -> not_sent，在途 sending/working/uncertain 只读转 attention 不自动下单）；
// - requestId 幂等重放与不同 payload 返回 409 冲突；
// - 残腿 repair（hedge_fill 与 reduce_residual）及 L233 handoff（强制 2 次独立读取，有挂单/有持仓 409 拒绝）；
// - 外来挂单/6 类条件单拦截与发单后 DB 写错触发 ledgerBlocked fail-closed。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { cmp } from '../src/decimal.ts';
import { createOkxKoruEngine } from '../src/exdiv-arb/okx-koru/engine.ts';
import { openOkxKoruStore } from '../src/exdiv-arb/okx-koru/store.ts';
import {
  formatOkxKoruClOrdId,
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_CL_ORD_ID_RE,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  type OkxKoruEngine,
  type OkxKoruEngineOptions,
} from '../src/exdiv-arb/okx-koru/types.ts';
import {
  FAKE_OKX_CREDENTIALS,
  FAKE_OKX_UID,
  FakeOkxKoru,
  OKX_ALGO_ORD_TYPES,
} from './helpers/fake-okx-koru.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const signal = () => new AbortController().signal;

async function createReadyEngine(
  t: test.TestContext,
  opts: {
    nowMs?: number;
    posMode?: 'net_mode' | 'long_short_mode';
    engineOverrides?: Partial<OkxKoruEngineOptions>;
  } = {},
): Promise<{ dir: string; fake: FakeOkxKoru; engine: OkxKoruEngine; alerts: { category: string; text: string }[] }> {
  const dir = makeTempDir('tp-okx-koru-eng-');
  const fake = new FakeOkxKoru(opts.nowMs ?? Date.UTC(2026, 11, 22, 16, 0, 0));
  if (opts.posMode) fake.posMode = opts.posMode;
  // 基准整价便于核对 3:1：EWY = 100.00，KORU = 50.000
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const alerts: { category: string; text: string }[] = [];
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    notify: (category, text) => { alerts.push({ category, text }); },
    notifyOnce: (_key, category, text) => { alerts.push({ category, text }); return true; },
    reconcileOrderGraceMs: 160_000,
    reconcileNotFoundMinGapMs: 10_000,
    handoffReadGapMs: 3_000,
    pendingLagRetryDelayMs: 50,
    sleep: async (ms, sig) => {
      if (sig?.aborted) throw new Error('aborted');
      fake.clock += ms;
    },
    ...opts.engineOverrides,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await engine.refreshMarket(signal());
  return { dir, fake, engine, alerts };
}

test('正常多批 3× EWY Maker + 1× KORU Taker 开仓，单向与双向 reduceOnly 分批及一键全平', async t => {
  // 1. 单向持仓模式（net_mode）：两批开仓 -> 按 50% 分批平仓 -> 一键全平
  const oneWay = await createReadyEngine(t, { posMode: 'net_mode' });
  const openPrev = await oneWay.engine.previewOpen({
    totalNotionalUsd: 16_000, // EWY 12_000 (120 股), KORU 4_000 (80 股)
    sliceEwyNotionalUsd: 6_000, // 拆成 2 批，每批 EWY 60 股 + KORU 40 股
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  assert.equal(openPrev.plannedSlices, 2);
  assert.equal(openPrev.posMode, 'one-way');

  const opened = await oneWay.engine.executeOpen({ previewId: openPrev.previewId }, 'req-ow-open-1', 'sess-1', signal());
  assert.equal(opened.job.status, 'completed');
  assert.equal(opened.job.completedSlices, 2);
  assert.equal(opened.position.status, 'open');
  assert.equal(cmp(opened.position.ewyQty, '120'), 0);
  assert.equal(cmp(opened.position.koruQty, '80'), 0);

  const openOrderCalls = oneWay.fake.callsFor('POST /api/v5/trade/order');
  assert.equal(openOrderCalls.length, 4, '两批开仓应发 2 笔 EWY Maker + 2 笔 KORU IOC');
  for (const c of openOrderCalls) {
    assert.match(String(c.body?.clOrdId), OKX_KORU_CL_ORD_ID_RE);
    assert.equal(c.body?.tdMode, 'cross');
    assert.equal(c.body?.posSide, 'net');
  }
  assert.equal(openOrderCalls[0]!.body?.ordType, 'post_only');
  assert.equal(openOrderCalls[1]!.body?.ordType, 'ioc');

  // 单向 50% 只减分批平仓（reduceOnly: true）
  await oneWay.engine.refreshMarket(signal());
  const halfClosePrev = await oneWay.engine.previewClose({
    fullClose: false,
    closeRatio: 0.5,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  assert.equal(halfClosePrev.fullClose, false);
  const halfClosed = await oneWay.engine.executeClose({ previewId: halfClosePrev.previewId }, 'req-ow-close-1', 'sess-1', signal());
  assert.equal(halfClosed.position.status, 'open');
  assert.equal(cmp(halfClosed.position.ewyQty, '60'), 0);
  assert.equal(cmp(halfClosed.position.koruQty, '40'), 0);

  const closeOrderCalls = oneWay.fake.callsFor('POST /api/v5/trade/order').slice(4);
  for (const c of closeOrderCalls) {
    assert.equal(c.body?.reduceOnly, true, '单向平仓必须携带 reduceOnly=true');
  }

  // 一键全平（fullClose: true）
  await oneWay.engine.refreshMarket(signal());
  const fullClosePrev = await oneWay.engine.previewClose({
    fullClose: true,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  assert.equal(fullClosePrev.fullClose, true);
  const fullClosed = await oneWay.engine.executeClose({ previewId: fullClosePrev.previewId }, 'req-ow-close-2', 'sess-1', signal());
  assert.equal(fullClosed.position.status, 'flat');
  assert.equal(cmp(fullClosed.position.ewyQty, '0'), 0);
  assert.equal(cmp(fullClosed.position.koruQty, '0'), 0);
  assert.ok(fullClosed.position.closedAt !== null);

  // 2. 双向持仓模式（long_short_mode）：posSide='long'/'short' 且不传 reduceOnly
  const hedge = await createReadyEngine(t, { posMode: 'long_short_mode' });
  const hOpenPrev = await hedge.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  assert.equal(hOpenPrev.posMode, 'hedge');
  const hOpened = await hedge.engine.executeOpen({ previewId: hOpenPrev.previewId }, 'req-h-open-1', 'sess-1', signal());
  assert.equal(hOpened.position.status, 'open');
  assert.equal(cmp(hOpened.position.ewyQty, '60'), 0);
  assert.equal(cmp(hOpened.position.koruQty, '40'), 0);

  const hOrders = hedge.fake.callsFor('POST /api/v5/trade/order');
  assert.equal(hOrders[0]!.body?.posSide, 'long');
  assert.equal(hOrders[0]!.body?.reduceOnly, undefined, '双向模式不得传 reduceOnly');
  assert.equal(hOrders[1]!.body?.posSide, 'short');
  assert.equal(hOrders[1]!.body?.reduceOnly, undefined);

  await hedge.engine.refreshMarket(signal());
  const hClosePrev = await hedge.engine.previewClose({
    fullClose: true,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  const hClosed = await hedge.engine.executeClose({ previewId: hClosePrev.previewId }, 'req-h-close-1', 'sess-1', signal());
  assert.equal(hClosed.position.status, 'flat');
  assert.equal(cmp(hClosed.position.ewyQty, '0'), 0);
  assert.equal(cmp(hClosed.position.koruQty, '0'), 0);
});

test('Post-Only cancelSource=31 拒单有界追价重挂通过，以及超 maxRepostsPerSlice 零敞口停批', async t => {
  // 1. 前 2 次 Post-Only 触价被拒（cancelSource='31'）且盘口漂移 1 tick -> 第 3 次追价成交并完成 KORU 对冲
  const okCase = await createReadyEngine(t);
  okCase.fake.postOnlyRejectCount = 2;
  okCase.fake.bookDriftTicksOnPostOnlyReject = 1;

  const p1 = await okCase.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r1 = await okCase.engine.executeOpen({ previewId: p1.previewId }, 'req-po-ok', 'sess-1', signal());
  assert.equal(r1.position.status, 'open');
  assert.equal(okCase.fake.postOnlyRejectedTotal, 2);
  assert.ok(r1.job.repostCount >= 2, '应记录至少 2 次 Post-Only 追价重挂');
  assert.ok(cmp(r1.position.ewyQty, '0') > 0 && cmp(r1.position.koruQty, '0') > 0);

  // 2. 连续拒单超过 maxRepostsPerSlice -> 零敞口停批，不发 KORU 对冲单
  const capCase = await createReadyEngine(t);
  capCase.fake.postOnlyRejectCount = 10;
  capCase.fake.bookDriftTicksOnPostOnlyReject = 0;

  const p2 = await capCase.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 2,
    sliceIntervalSec: 1,
  }, signal());
  const r2 = await capCase.engine.executeOpen({ previewId: p2.previewId }, 'req-po-cap', 'sess-1', signal());
  assert.equal(r2.position.status, 'flat', '重挂耗尽且零成交必须保持 flat');
  assert.equal(cmp(r2.position.ewyQty, '0'), 0);
  assert.equal(cmp(r2.position.koruQty, '0'), 0);
  const koruOrders = capCase.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_KORU_INST_ID);
  assert.equal(koruOrders.length, 0, '首腿零成交不得发 KORU 对冲单');
});

test('首腿部分成交撤余 + L234 orders-pending 短暂滞留有界重试通过，以及持续滞留转 attention', async t => {
  // 1. 首腿 50% 部分成交后挂单超时撤余，orders-pending 短暂滞留 2 次读后消失 -> L234 有界重试核清并按 50% 成交对冲 KORU
  const lagOk = await createReadyEngine(t);
  lagOk.fake.ewyFillMode = 'partial_rest';
  lagOk.fake.ewyPartialRatio = 0.5;
  lagOk.fake.ewyPartialCount = 1;
  lagOk.fake.pendingLagReads = 2;

  const p1 = await lagOk.engine.previewOpen({
    totalNotionalUsd: 8_000, // 单批目标 EWY 60 股 -> 50% 部分成交 30 股 -> 对冲 KORU 20 股
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 3,
    sliceIntervalSec: 1,
  }, signal());
  const r1 = await lagOk.engine.executeOpen({ previewId: p1.previewId }, 'req-l234-ok', 'sess-1', signal());
  assert.equal(r1.position.status, 'open', 'L234 短暂滞留 2 次清除后须正常完成对冲');
  assert.equal(cmp(r1.position.ewyQty, '30'), 0);
  assert.equal(cmp(r1.position.koruQty, '20'), 0);
  assert.ok(lagOk.fake.count('GET /api/v5/trade/orders-pending') >= 3, '须执行多次 orders-pending 复读核清');

  // 2. orders-pending 持续滞留超过有界预算 -> 停发续批并转 attention + 触发 exdiv-arb-fault
  const lagFail = await createReadyEngine(t);
  lagFail.fake.ewyFillMode = 'partial_rest';
  lagFail.fake.ewyPartialRatio = 0.5;
  lagFail.fake.pendingLagReads = Number.POSITIVE_INFINITY;

  const p2 = await lagFail.engine.previewOpen({
    totalNotionalUsd: 16_000, // 2 批，第 1 批撤余后持续滞留即须停发第 2 批
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 3,
    sliceIntervalSec: 1,
  }, signal());
  const r2 = await lagFail.engine.executeOpen({ previewId: p2.previewId }, 'req-l234-fail', 'sess-1', signal());
  assert.equal(r2.position.status, 'attention', 'orders-pending 持续滞留必须转 attention');
  assert.equal(r2.job.status, 'attention');
  assert.ok(lagFail.alerts.some(a => a.category === 'exdiv-arb-fault'), '持续滞留须推送 exdiv-arb-fault 告警');
});

test('首腿已成交但缺新鲜指数价（不降级 mid）、KORU IOC 部分成交耗尽与 non_ioc 异常返回 live 均停批转 attention 并告警', async t => {
  // 1. 首腿 EWY 成交后双腿指数价突然失效 -> 严禁降级 mid，零发 KORU 单，立即停批转 attention + 告警
  const noIdx = await createReadyEngine(t);
  const p1 = await noIdx.engine.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  // 首单发出后立即令 KORU 指数价缺失
  const origFetch = noIdx.fake.fetch;
  noIdx.fake.fetch = async (url, init) => {
    const res = await origFetch(url, init);
    if (init.method?.toUpperCase() === 'POST' && new URL(url).pathname === '/api/v5/trade/order') {
      noIdx.fake.indexFaults[OKX_KORU_ULY] = 'missing';
    }
    return res;
  };
  const r1 = await noIdx.engine.executeOpen({ previewId: p1.previewId }, 'req-noidx', 'sess-1', signal());
  assert.equal(r1.position.status, 'attention');
  assert.equal(r1.job.status, 'attention');
  assert.equal(
    noIdx.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_KORU_INST_ID).length,
    0,
    '缺新鲜指数价绝不可降级 mid 发 KORU 对冲单',
  );
  assert.equal(
    noIdx.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_EWY_INST_ID).length,
    1,
    '对冲受阻后必须立即停发第 2 批 EWY',
  );
  assert.ok(noIdx.alerts.some(a => a.category === 'exdiv-arb-fault'));

  // 2. KORU IOC 连续部分成交耗尽重试 -> 停发续批、转 attention、发告警
  const partialIoc = await createReadyEngine(t);
  partialIoc.fake.koruIocMode = 'partial';
  partialIoc.fake.koruIocPartialRatio = 0.2;
  partialIoc.fake.koruIocPartialCount = 10;
  const p2 = await partialIoc.engine.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r2 = await partialIoc.engine.executeOpen({ previewId: p2.previewId }, 'req-ioc-part', 'sess-1', signal());
  assert.equal(r2.position.status, 'attention');
  assert.equal(r2.job.status, 'attention');
  assert.equal(
    partialIoc.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_EWY_INST_ID).length,
    1,
    'IOC 对冲未补足必须停发续批',
  );
  assert.ok(partialIoc.alerts.some(a => a.category === 'exdiv-arb-fault'));

  // 3. KORU IOC 异常返回 live（non_ioc）-> 立即撤单停发、转 attention、发告警
  const nonIoc = await createReadyEngine(t);
  nonIoc.fake.koruIocMode = 'non_ioc_live';
  const p3 = await nonIoc.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r3 = await nonIoc.engine.executeOpen({ previewId: p3.previewId }, 'req-non-ioc', 'sess-1', signal());
  assert.equal(r3.position.status, 'attention');
  assert.ok(nonIoc.fake.count('POST /api/v5/trade/cancel-order') >= 1, 'IOC 异常返回 live 必须立即尝试撤单');
  assert.ok(nonIoc.alerts.some(a => a.category === 'exdiv-arb-fault'));
});

test('超时/502/uncertain 绝不重发；原 clOrdId 核单严守 L039/L093 160s + 3 次 + 10s 间隔门槛及多页 fills/重复 tradeId 去重', async t => {
  // 1. 发单超时且远端未创建 -> 绝不重发 -> 未满 160s 或未满 3 次/10s 间隔不得判 not_created，满足门槛后才判 not_created
  const notCreatedCase = await createReadyEngine(t);
  notCreatedCase.fake.placeOrderFaultQueue.push({ instId: OKX_EWY_INST_ID, kind: 'timeout', createRemote: false });

  const p1 = await notCreatedCase.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r1 = await notCreatedCase.engine.executeOpen({ previewId: p1.previewId }, 'req-unc-nc', 'sess-1', signal());
  assert.equal(notCreatedCase.fake.count('POST /api/v5/trade/order'), 1, '超时绝不得重发');
  assert.equal(r1.position.status, 'attention');

  // 第 1 次核单：时间仅推进 30s (< 160s) -> 必须保持 uncertain，不可判 not_created
  notCreatedCase.fake.clock += 30_000;
  const rec1 = await notCreatedCase.engine.reconcile('req-rec-1', 'sess-1', signal());
  assert.equal(rec1.resolved, false, '未满 160s 窗绝不可提前判定 not_created');
  assert.equal(rec1.position.status, 'attention');

  // 推进超过 160s 后，第 2 次核单（间隔 > 10s，累计第 2 次查无 < 3）-> 仍保持 uncertain
  notCreatedCase.fake.clock += 140_000;
  const rec2 = await notCreatedCase.engine.reconcile('req-rec-2', 'sess-1', signal());
  assert.equal(rec2.resolved, false, '查无次数不足 3 次绝不可判定 not_created');

  // 间隔仅 2s (< 10s minGap) -> 不增加有效查无计数，仍不可判 not_created
  notCreatedCase.fake.clock += 2_000;
  const recTooClose = await notCreatedCase.engine.reconcile('req-rec-2b', 'sess-1', signal());
  assert.equal(recTooClose.resolved, false, '相邻查无间隔不足 10s 不得计入有效查无');

  // 间隔 12s (>= 10s)，满足 160s + 3 次查无 + 0 成交反证 -> 才允许判定 not_created 并收敛
  notCreatedCase.fake.clock += 12_000;
  const rec3 = await notCreatedCase.engine.reconcile('req-rec-3', 'sess-1', signal());
  const trackedOrders = notCreatedCase.engine.stateView().recentJobs.flatMap(j => j.orders);
  assert.ok(trackedOrders.some(o => o.status === 'not_created'), '满足 L039/L093 三重门槛后须标为 not_created');
  assert.equal(rec3.resolved, true);

  // 2. 发单 HTTP 502 但远端实际已成交 + fills 多页分页与重复 tradeId 去重
  const filledRemote = await createReadyEngine(t);
  filledRemote.fake.fillsPageSize = 1;
  filledRemote.fake.duplicateFillTradeId = true;
  filledRemote.fake.placeOrderFaultQueue.push({
    instId: OKX_EWY_INST_ID,
    kind: 'http_502',
    createRemote: true,
    remoteFillMode: 'filled',
  });
  const p2 = await filledRemote.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r2 = await filledRemote.engine.executeOpen({ previewId: p2.previewId }, 'req-unc-filled', 'sess-1', signal());
  assert.equal(r2.position.status, 'attention');
  assert.equal(filledRemote.fake.count('POST /api/v5/trade/order'), 1, 'HTTP 502 绝不得盲目重发');

  const recFilled = await filledRemote.engine.reconcile('req-rec-filled', 'sess-1', signal());
  assert.equal(cmp(recFilled.remoteEwyLong, '60'), 0);
  assert.equal(cmp(recFilled.remoteKoruShort, '0'), 0);
  assert.ok(recFilled.recommendedRepair === 'hedge_fill' || recFilled.recommendedRepair === 'reduce_residual');
  // 验证重复 tradeId 未导致双倍记账
  const recoveredOrders = filledRemote.engine.stateView().recentJobs.flatMap(j => j.orders);
  const ewyOrd = recoveredOrders.find(o => o.instId === OKX_EWY_INST_ID);
  assert.ok(ewyOrd);
  assert.equal(cmp(ewyOrd.filledSz, '60'), 0, 'fills 多页与重复 tradeId 必须严格去重，不得重复计入成交量');
});

test('进程重启恢复：prepared 转 not_sent，在途 sending/working/uncertain 只读转 attention 且零自动发单/撤单', async t => {
  const dir = makeTempDir('tp-okx-koru-boot-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));

  // 先正常建库并保存专户
  const e1 = createOkxKoruEngine({ dataDir: dir, fetchImpl: fake.fetch, now: () => fake.clock });
  await e1.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  e1.close();

  // 通过 store 正式 API 注入模拟崩溃残留：1 个 running job + 1 条 prepared 订单 + 1 条 working 订单
  const store = openOkxKoruStore(dir, () => fake.clock);
  const now = fake.clock;
  const jobId = 'job-crash-001';
  const cidPrep = formatOkxKoruClOrdId('aabbccddeeff00', 'mo', 1, 0);
  const cidWork = formatOkxKoruClOrdId('aabbccddeeff00', 'ho', 1, 0);

  const jobObj = {
    id: jobId,
    requestId: 'req-crash',
    action: 'open' as const,
    status: 'running' as const,
    bindingUid: FAKE_OKX_UID,
    totalTargetEwyQty: '60',
    completedEwyQty: '60',
    completedKoruQty: '0',
    plannedSlices: 1,
    completedSlices: 0,
    repostCount: 0,
    hedgeRetryCount: 0,
    stopRequested: false,
    stopReason: null,
    errorMessage: null,
    summary: 'crash',
    orders: [],
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
  const makeOrder = (clOrdId: string, role: 'mo' | 'ho', instId: typeof OKX_EWY_INST_ID | typeof OKX_KORU_INST_ID, status: 'prepared' | 'working') => ({
    clOrdId,
    jobId,
    batchIndex: 1,
    role,
    instId,
    side: role === 'mo' ? ('buy' as const) : ('sell' as const),
    posSide: 'net' as const,
    ordType: role === 'mo' ? ('post_only' as const) : ('ioc' as const),
    reduceOnly: false,
    requestedPx: '100',
    requestedSz: '60',
    remoteOrdId: status === 'working' ? '90001' : null,
    status,
    filledSz: '0',
    hedgedEwySz: '0',
    avgPx: null,
    fee: '0',
    cancelSource: null,
    errorCode: null,
    errorMessage: null,
    fillsByTradeId: {},
    notFoundChecks: 0,
    firstNotFoundAt: null,
    lastNotFoundAt: null,
    sentAt: status === 'working' ? now : null,
    exchangeUpdatedAt: null,
    createdAt: now,
    updatedAt: now,
  });
  store.persistOrderIntent(jobObj, makeOrder(cidPrep, 'mo', OKX_EWY_INST_ID, 'prepared'));
  store.persistOrderIntent(jobObj, makeOrder(cidWork, 'ho', OKX_KORU_INST_ID, 'working'));
  store.close();

  const callsBeforeBoot = fake.calls.length;
  const bootAlerts: string[] = [];
  const e2 = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: fake.fetch,
    now: () => fake.clock,
    notify: (_c, text) => { bootAlerts.push(text); },
    notifyOnce: (_k, _c, text) => { bootAlerts.push(text); return true; },
  });
  t.after(() => { e2.close(); removeTempDir(dir); });

  assert.equal(fake.calls.length, callsBeforeBoot, '重启恢复严禁自动发单或自动撤单');
  const st = e2.stateView();
  assert.equal(st.position.status, 'attention', '在途 working 订单重启后必须转 attention');
  const allOrders = st.recentJobs.flatMap(j => j.orders);
  const prepOrd = allOrders.find(o => o.clOrdId === cidPrep);
  const workOrd = allOrders.find(o => o.clOrdId === cidWork);
  assert.equal(prepOrd?.status, 'not_sent', 'prepared 订单重启后须标为 not_sent');
  assert.ok(workOrd && (workOrd.status === 'uncertain' || workOrd.status === 'working'), '在途订单不得自动结清');
  assert.ok(bootAlerts.length > 0, '重启检出在途未决须发出高优告警');
});

test('requestId 幂等重放与同 requestId 不同 payload / 不同 subject 返回 409 冲突', async t => {
  const { fake, engine } = await createReadyEngine(t);

  // 1. saveConfig 幂等与冲突
  const cfg0 = engine.stateView().config;
  const saved1 = engine.saveConfig({ expectedRevision: cfg0.revision, config: { slippageBp: 40 } }, 'req-cfg-idem', 'sess-A');
  const saved2 = engine.saveConfig({ expectedRevision: cfg0.revision, config: { slippageBp: 40 } }, 'req-cfg-idem', 'sess-A');
  assert.equal(saved2.revision, saved1.revision, '同 requestId 同 payload 须幂等返回原结果');
  assert.equal(saved2.slippageBp, 40);

  assert.throws(
    () => engine.saveConfig({ expectedRevision: cfg0.revision, config: { slippageBp: 55 } }, 'req-cfg-idem', 'sess-A'),
    (err: unknown) => err instanceof ContractError && err.status === 409,
    '同 requestId 不同 payload 必须返回 409 冲突',
  );
  assert.throws(
    () => engine.saveConfig({ expectedRevision: cfg0.revision, config: { slippageBp: 40 } }, 'req-cfg-idem', 'sess-B'),
    (err: unknown) => err instanceof ContractError && err.status === 409,
    '跨会话复用 requestId 必须返回 409 冲突',
  );

  // 2. executeOpen 幂等重放不重复发单
  const prev = await engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 40,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const first = await engine.executeOpen({ previewId: prev.previewId }, 'req-open-idem', 'sess-A', signal());
  const orderCountAfterFirst = fake.count('POST /api/v5/trade/order');
  const replay = await engine.executeOpen({ previewId: prev.previewId }, 'req-open-idem', 'sess-A', signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), orderCountAfterFirst, '重放同 requestId 严禁重复下单');
  assert.equal(replay.job.id, first.job.id);
});

test('残腿修复 repair（hedge_fill 与 reduce_residual）及 L233 handoff（强制两次独立读取、有挂单或有持仓 409 拒绝）', async t => {
  // 1. 构造残腿 attention（EWY 已多 60 股，KORU 0 股）-> hedge_fill 补齐 KORU 40 股恢复 open
  const hedgeRepair = await createReadyEngine(t);
  hedgeRepair.fake.koruIocMode = 'zero'; // 让 KORU 对冲零成交进入 attention
  const p1 = await hedgeRepair.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await hedgeRepair.engine.executeOpen({ previewId: p1.previewId }, 'req-mk-res-1', 'sess-1', signal());
  assert.equal(hedgeRepair.engine.stateView().position.status, 'attention');

  // 恢复 KORU 流动性，预演并执行 hedge_fill 补齐对冲
  hedgeRepair.fake.koruIocMode = 'full';
  await hedgeRepair.engine.refreshMarket(signal());
  const rp1 = await hedgeRepair.engine.previewRepair({ mode: 'hedge_fill' }, signal());
  assert.equal(rp1.mode, 'hedge_fill');
  assert.equal(rp1.instId, OKX_KORU_INST_ID);
  assert.equal(cmp(rp1.qty, '40'), 0);

  const repaired1 = await hedgeRepair.engine.executeRepair({ previewId: rp1.previewId }, 'req-rep-hedge', 'sess-1', signal());
  assert.equal(repaired1.position.status, 'open');
  assert.equal(cmp(repaired1.position.ewyQty, '60'), 0);
  assert.equal(cmp(repaired1.position.koruQty, '40'), 0);

  // 2. 构造残腿 attention（EWY 已多 60 股，KORU 0 股）-> reduce_residual 只减平掉多余 EWY 恢复 flat
  const reduceRepair = await createReadyEngine(t);
  reduceRepair.fake.koruIocMode = 'zero';
  const p2 = await reduceRepair.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await reduceRepair.engine.executeOpen({ previewId: p2.previewId }, 'req-mk-res-2', 'sess-1', signal());
  assert.equal(reduceRepair.engine.stateView().position.status, 'attention');

  reduceRepair.fake.koruIocMode = 'full';
  await reduceRepair.engine.refreshMarket(signal());
  const rp2 = await reduceRepair.engine.previewRepair({ mode: 'reduce_residual' }, signal());
  assert.equal(rp2.mode, 'reduce_residual');
  assert.equal(rp2.instId, OKX_EWY_INST_ID);
  assert.equal(rp2.reduceOnly, true);
  assert.equal(cmp(rp2.qty, '60'), 0);

  const repaired2 = await reduceRepair.engine.executeRepair({ previewId: rp2.previewId }, 'req-rep-reduce', 'sess-1', signal());
  assert.equal(repaired2.position.status, 'flat');
  assert.equal(cmp(repaired2.position.ewyQty, '0'), 0);

  // 3. L233 handoff：有挂单 409、有条件单 409、flat_confirm 仍有实仓 409；清仓无挂单时强制 2 次独立读取（间隔 >= 3s）才放行
  const ho = await createReadyEngine(t);
  ho.fake.koruIocMode = 'zero';
  const p3 = await ho.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await ho.engine.executeOpen({ previewId: p3.previewId }, 'req-ho-seed', 'sess-1', signal());
  assert.equal(ho.engine.stateView().position.status, 'attention');

  // 3a. 存在外来挂单 -> handoff 409 拒绝
  ho.fake.addForeignOrder(OKX_EWY_INST_ID, 'manualOrdHandoff');
  await assert.rejects(
    () => ho.engine.handoff({ mode: 'sync_remote', confirmed: true }, 'req-ho-ord-blk', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409,
  );
  ho.fake.foreignPendingOrders = [];

  // 3b. 远端仍有 60 EWY 持仓时 flat_confirm 必须 409 拒绝
  await assert.rejects(
    () => ho.engine.handoff({ mode: 'flat_confirm', confirmed: true }, 'req-ho-pos-blk', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409,
  );

  // 3c. sync_remote 在 0 挂单 0 条件单下强制执行 2 次独立读取（间隔 >= 3s）并同步远端实仓
  const pendingReadsBefore = ho.fake.count('GET /api/v5/trade/orders-pending');
  const clockBefore = ho.fake.clock;
  const syncRes = await ho.engine.handoff({ mode: 'sync_remote', confirmed: true }, 'req-ho-sync', 'sess-1', signal());
  assert.ok(ho.fake.count('GET /api/v5/trade/orders-pending') - pendingReadsBefore >= 2, 'L233 交接必须执行 2 次独立挂单读取');
  assert.ok(ho.fake.clock - clockBefore >= 3_000, 'L233 两次独立读取间隔须 >= handoffReadGapMs');
  assert.equal(syncRes.mode, 'sync_remote');
  assert.equal(cmp(syncRes.position.ewyQty, '60'), 0);

  // 3d. 人工在外部平净后，flat_confirm 双读通过归零
  ho.fake.setPosition(OKX_EWY_INST_ID, 'long', '0');
  ho.fake.setPosition(OKX_KORU_INST_ID, 'short', '0');
  const flatRes = await ho.engine.handoff({ mode: 'flat_confirm', confirmed: true }, 'req-ho-flat', 'sess-1', signal());
  assert.equal(flatRes.mode, 'flat_confirm');
  assert.equal(flatRes.position.status, 'flat');
  assert.equal(cmp(flatRes.position.ewyQty, '0'), 0);
  assert.equal(cmp(flatRes.position.koruQty, '0'), 0);
});

test('外来挂单与全部 6 类条件单拦截开仓；发单后 DB 失败触发 ledgerBlocked fail-closed', async t => {
  // 1. 外来普通挂单 -> 409 阻断且零发单
  const foreignCase = await createReadyEngine(t);
  foreignCase.fake.addForeignOrder(OKX_EWY_INST_ID, 'externalOrder999');
  const p1 = await foreignCase.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await assert.rejects(
    () => foreignCase.engine.executeOpen({ previewId: p1.previewId }, 'req-for-ord', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409,
  );
  assert.equal(foreignCase.fake.count('POST /api/v5/trade/order'), 0);
  foreignCase.fake.foreignPendingOrders = [];

  // 2. 7 类条件单逐一拦截（conditional, oco, trigger, move_order_stop, iceberg, twap, chase）
  for (const algoType of OKX_ALGO_ORD_TYPES) {
    foreignCase.fake.foreignAlgos = [];
    foreignCase.fake.addForeignAlgo(OKX_KORU_INST_ID, algoType);
    await foreignCase.engine.refreshMarket(signal());
    const pa = await foreignCase.engine.previewOpen({
      totalNotionalUsd: 8_000,
      sliceEwyNotionalUsd: 6_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 1,
    }, signal());
    await assert.rejects(
      () => foreignCase.engine.executeOpen({ previewId: pa.previewId }, `req-algo-${algoType}`, 'sess-1', signal()),
      (err: unknown) => err instanceof ContractError && err.status === 409,
      `存在 ${algoType} 条件单时必须 409 拦截开仓`,
    );
  }
  assert.equal(foreignCase.fake.count('POST /api/v5/trade/order'), 0);

  // 3. 发单后 DB 写盘失败 -> 立刻置 ledgerBlocked=true fail-closed 锁死后续发单并发高优告警
  let failWriterAfterPost = false;
  let postSeen = false;
  const dbFail = await createReadyEngine(t, {
    engineOverrides: {
      assertWriter: () => {
        if (failWriterAfterPost && postSeen) {
          throw new Error('simulated sqlite disk I/O error after send');
        }
      },
    },
  });
  const baseFetch = dbFail.fake.fetch;
  dbFail.fake.fetch = async (url, init) => {
    const res = await baseFetch(url, init);
    if (init.method?.toUpperCase() === 'POST' && new URL(url).pathname === '/api/v5/trade/order') {
      postSeen = true;
    }
    return res;
  };
  const pDb = await dbFail.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  failWriterAfterPost = true;

  await assert.rejects(() => dbFail.engine.executeOpen({ previewId: pDb.previewId }, 'req-db-fail', 'sess-1', signal()));
  failWriterAfterPost = false; // 恢复写者以核查 ledgerBlocked 状态持久封锁
  const blockedView = dbFail.engine.stateView();
  assert.equal(blockedView.ledgerBlocked, true, '发单后 DB 写错必须立起 ledgerBlocked=true');
  assert.ok(dbFail.alerts.some(a => a.category === 'exdiv-arb-fault'), 'ledgerBlocked 须触发 exdiv-arb-fault 告警');

  await assert.rejects(
    () => dbFail.engine.previewOpen({
      totalNotionalUsd: 8_000,
      sliceEwyNotionalUsd: 6_000,
    }, signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409,
    'ledgerBlocked 激活期间必须 fail-closed 拦截所有新开仓预演',
  );
});

test('B-P0-1：Post-Only 在途部分成交后撤单遇网络错/重启转 attention -> reconcile 完整入账且费用不丢不重复', async t => {
  // 场景 1：60 股在途部分成交 30 股 -> 撤单遇网络错转 attention -> 远端撤清余量 -> reconcile 完整入账 30 股，二次 reconcile 不重复记账
  const c1 = await createReadyEngine(t);
  c1.fake.ewyFillMode = 'partial_rest';
  c1.fake.ewyPartialRatio = 0.5;
  c1.fake.ewyPartialCount = 1;
  c1.fake.script('POST /api/v5/trade/cancel-order', () => {
    throw new TypeError('socket hang up during cancel');
  });

  const p1 = await c1.engine.previewOpen({
    totalNotionalUsd: 8_000, // 单批 EWY 60 股
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 3,
    sliceIntervalSec: 1,
  }, signal());
  const r1 = await c1.engine.executeOpen({ previewId: p1.previewId }, 'req-bp01-open1', 'sess-1', signal());
  assert.equal(r1.position.status, 'attention', '在途部分成交后撤单网络异常必须转 attention');
  assert.equal(cmp(r1.position.ewyQty, '0'), 0, '未终态前本地仓位尚未入账');

  // 远端将剩余 30 股撤清（终态 canceled，累计成交 30 股）
  const remoteOrd1 = [...c1.fake.orders.values()][0]!;
  remoteOrd1.row.state = 'canceled';
  remoteOrd1.row.cancelSource = '1';

  const rec1 = await c1.engine.reconcile('req-bp01-rec1', 'sess-1', signal());
  assert.equal(cmp(rec1.position.ewyQty, '30'), 0, 'reconcile 必须完整入账在途已成的 30 股，绝不丢账');
  assert.ok(rec1.position.feesUsd > 0.5 && rec1.position.feesUsd < 0.7, `费用应约 0.60 USDT，实得 ${rec1.position.feesUsd}`);

  const feesAfterFirstRec = rec1.position.feesUsd;
  const rec1Again = await c1.engine.reconcile('req-bp01-rec1-again', 'sess-1', signal());
  assert.equal(cmp(rec1Again.position.ewyQty, '30'), 0, '重复 reconcile 不得重复记账');
  assert.equal(rec1Again.position.feesUsd, feesAfterFirstRec, '重复 reconcile 不得重复累计手续费');

  // 场景 2：60 股在途部分成交 30 股 -> 撤单异常 -> 进程重启 -> 远端后续补齐成交满 60 股 -> 重启后 reconcile 完整入账全量 60 股
  const dir2 = makeTempDir('tp-okx-koru-bp01-boot-');
  const fake2 = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake2.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake2.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake2.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake2.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };
  fake2.ewyFillMode = 'partial_rest';
  fake2.ewyPartialRatio = 0.5;
  fake2.ewyPartialCount = 1;
  fake2.script('POST /api/v5/trade/cancel-order', () => {
    throw new TypeError('network reset before reboot');
  });

  const e1 = createOkxKoruEngine({
    dataDir: dir2,
    fetchImpl: (url, init) => fake2.fetch(url, init),
    now: () => fake2.clock,
    sleep: async (ms) => { fake2.clock += ms; },
  });
  await e1.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await e1.refreshMarket(signal());
  const p2 = await e1.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 3,
    sliceIntervalSec: 1,
  }, signal());
  const r2 = await e1.executeOpen({ previewId: p2.previewId }, 'req-bp01-open2', 'sess-1', signal());
  assert.equal(r2.position.status, 'attention');
  e1.close();

  // 模拟崩溃期间远端成交剩余 30 股（总计 60 股，新增独立 tradeId 与更大 billId）
  const remoteOrd2 = [...fake2.orders.values()][0]!;
  remoteOrd2.row.state = 'filled';
  remoteOrd2.row.accFillSz = '60';
  remoteOrd2.row.avgPx = '100.00';
  remoteOrd2.row.fee = '-1.200000';
  fake2.setPosition(OKX_EWY_INST_ID, 'long', '60', '100.00');
  fake2.fills.push({
    instType: 'SWAP',
    instId: OKX_EWY_INST_ID,
    tradeId: '799000000001',
    ordId: remoteOrd2.row.ordId,
    clOrdId: remoteOrd2.row.clOrdId,
    billId: '899000000000000001',
    fillPx: '100.00',
    fillSz: '30',
    side: 'buy',
    posSide: 'net',
    execType: 'M',
    feeCcy: 'USDT',
    fee: '-0.600000',
    ts: String(fake2.clock + 100),
  });

  const e2 = createOkxKoruEngine({
    dataDir: dir2,
    fetchImpl: (url, init) => fake2.fetch(url, init),
    now: () => fake2.clock,
    sleep: async (ms) => { fake2.clock += ms; },
  });
  t.after(() => { e2.close(); removeTempDir(dir2); });

  const rec2 = await e2.reconcile('req-bp01-rec2', 'sess-1', signal());
  assert.equal(cmp(rec2.position.ewyQty, '60'), 0, '重启后 reconcile 必须补齐并完整入账全量 60 股');
  assert.ok(rec2.position.feesUsd > 1.1 && rec2.position.feesUsd < 1.3, `两笔成交总费用应约 1.20 USDT，实得 ${rec2.position.feesUsd}`);
  const rec2Again = await e2.reconcile('req-bp01-rec2-again', 'sess-1', signal());
  assert.equal(cmp(rec2Again.position.ewyQty, '60'), 0);
  assert.equal(rec2Again.position.feesUsd, rec2.position.feesUsd);
});

test('B-P0-2 (L091)：reconcile 首读 positions 滞后空仓而 queryOrder 已成 60 股绝不抹零；远端突变 0 不绕过 L233 handoff', async t => {
  // 1. 构造 502 uncertain 但远端已成 60 股，reconcile 首读 positions 滞后返回 []，queryOrder 返回已成 60 股 -> 引擎重读新鲜现场，绝不抹零
  const lagCase = await createReadyEngine(t);
  lagCase.fake.placeOrderFaultQueue.push({
    instId: OKX_EWY_INST_ID,
    kind: 'http_502',
    createRemote: true,
    remoteFillMode: 'filled',
  });
  const p1 = await lagCase.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const r1 = await lagCase.engine.executeOpen({ previewId: p1.previewId }, 'req-bp02-open', 'sess-1', signal());
  assert.equal(r1.position.status, 'attention');
  assert.equal(cmp(r1.position.ewyQty, '0'), 0);

  lagCase.fake.positionsLagUntilOrderQuery = true;
  const rec1 = await lagCase.engine.reconcile('req-bp02-rec-l091', 'sess-1', signal());
  assert.equal(cmp(rec1.position.ewyQty, '60'), 0, 'L091：reconcile 绝不可用陈旧空仓抹零刚入账的 60 股');
  assert.equal(cmp(rec1.remoteEwyLong, '60'), 0, 'reconcile 须在查单后重读新鲜远端持仓');
  assert.equal(rec1.position.status, 'attention', '单边 60 股 EWY 无 KORU 对冲须保持 attention 等待修复');
  assert.equal(rec1.resolved, false);

  // 2. 本地非零（60 股 EWY）而远端突变为 0 -> 单次 reconcile 必须保持 attention，不得静默归零绕过 L233 handoff
  lagCase.fake.setPosition(OKX_EWY_INST_ID, 'long', '0');
  lagCase.fake.setPosition(OKX_KORU_INST_ID, 'short', '0');
  const recZero = await lagCase.engine.reconcile('req-bp02-rec-zero', 'sess-1', signal());
  assert.equal(recZero.resolved, false, '本地非零但远端突变为 0 时单次 reconcile 绝不可判 resolved=true');
  assert.equal(recZero.position.status, 'attention', '必须保持 attention，强制走 L233 双读 handoff(flat_confirm)');
  assert.equal(cmp(recZero.position.ewyQty, '60'), 0, '未走 L233 handoff 前不得静默把本地持仓抹零');
});

test('B-P0-3：多批开仓累计耗时超过短 settleTimeoutMs，首腿超时仍正常撤单且成交后 KORU 对冲不被中止', async t => {
  const dir = makeTempDir('tp-okx-koru-bp03-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const shortSettleMs = 500;
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    settleTimeoutMs: shortSettleMs,
    pendingLagRetryDelayMs: 20,
    sleep: async (ms, sig) => {
      if (sig?.aborted) return;
      const wallMs = Math.min(ms, 220);
      await new Promise<void>(resolve => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          sig?.removeEventListener('abort', onAbort);
          resolve();
        }, wallMs);
        sig?.addEventListener('abort', onAbort, { once: true });
      });
      if (!sig?.aborted) fake.clock += ms;
    },
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  const cfg0 = engine.stateView().config;
  engine.saveConfig({
    expectedRevision: cfg0.revision,
    config: { makerOrderTimeoutMs: 600 },
  }, 'req-bp03-cfg', 'sess-1');
  await engine.refreshMarket(signal());

  // 第 1 批首单挂单等待 600ms（真实墙钟 > shortSettleMs=500ms）后触发超时撤单，撤单后切换立即满成并完成 2 批全量对冲
  fake.ewyFillMode = 'rest';
  fake.ewyFillAfterQueries = 0;
  fake.script('POST /api/v5/trade/cancel-order', () => {
    fake.ewyFillMode = 'full';
    return null;
  });

  const prev = await engine.previewOpen({
    totalNotionalUsd: 16_000, // 2 批：每批 60 EWY + 40 KORU
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());

  const wallStart = Date.now();
  const res = await engine.executeOpen({ previewId: prev.previewId }, 'req-bp03-open', 'sess-1', signal());
  const wallElapsed = Date.now() - wallStart;

  assert.ok(wallElapsed >= shortSettleMs, `累计墙钟耗时（${wallElapsed}ms）须超过 settleTimeoutMs（${shortSettleMs}ms）以覆盖外层超时回归`);
  assert.ok(fake.count('POST /api/v5/trade/cancel-order') >= 1, '首腿超时必须正常发起撤单，绝不可跳过撤单留活单');
  assert.equal(res.job.status, 'completed', '单阶段独立预算下多批开仓与 KORU 对冲须全部完成');
  assert.equal(res.position.status, 'open');
  assert.equal(cmp(res.position.ewyQty, '120'), 0);
  assert.equal(cmp(res.position.koruQty, '80'), 0);
});

test('B-P1-1：long_short_mode 双向持仓只减平仓遇 L234 orders-pending 短暂滞留（回显 reduceOnly=false）有界重试通过', async t => {
  const hedge = await createReadyEngine(t, { posMode: 'long_short_mode' });
  const openPrev = await hedge.engine.previewOpen({
    totalNotionalUsd: 8_000, // EWY 60 股 + KORU 40 张
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await hedge.engine.executeOpen({ previewId: openPrev.previewId }, 'req-bp11-open', 'sess-1', signal());

  // 双向只减平仓：首腿 50% 部分成交撤余并在 orders-pending 短暂滞留 2 次（远端回显 reduceOnly="false"）
  hedge.fake.ewyFillMode = 'partial_rest';
  hedge.fake.ewyPartialRatio = 0.5;
  hedge.fake.ewyPartialCount = 1;
  hedge.fake.pendingLagReads = 2;

  await hedge.engine.refreshMarket(signal());
  const closePrev = await hedge.engine.previewClose({
    fullClose: false,
    closeRatio: 0.5, // 目标平 30 股 EWY -> 50% 部分成交 15 股 -> 对冲平 10 张 KORU
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());

  const pendingReadsBefore = hedge.fake.count('GET /api/v5/trade/orders-pending');
  const closed = await hedge.engine.executeClose({ previewId: closePrev.previewId }, 'req-bp11-close', 'sess-1', signal());
  const pendingReadsDelta = hedge.fake.count('GET /api/v5/trade/orders-pending') - pendingReadsBefore;

  assert.equal(closed.job.status, 'completed', '双向持仓只减平仓 L234 滞留回显 reduceOnly=false 不得误转 attention');
  assert.equal(closed.position.status, 'open');
  assert.equal(cmp(closed.position.ewyQty, '45'), 0);
  assert.equal(cmp(closed.position.koruQty, '30'), 0);
  assert.ok(pendingReadsDelta >= 3, `L234 滞留应触发多次 orders-pending 复读核清，实得 ${pendingReadsDelta}`);
});

test('B-P1-3：executeClose 全平兜底 KORU 尾单遇 IOC 零成交或部分成交耗尽重试 -> 转 attention + 告警，绝不静默标 completed', async t => {
  const seedKoruOnlyOpen = async () => {
    const ctx = await createReadyEngine(t);
    ctx.fake.setPosition(OKX_EWY_INST_ID, 'long', '0');
    ctx.fake.setPosition(OKX_KORU_INST_ID, 'short', '40', '50.000');
    const ho = await ctx.engine.handoff({ mode: 'sync_remote', confirmed: true }, 'req-bp13-seed', 'sess-1', signal());
    assert.equal(ho.position.status, 'open');
    assert.equal(cmp(ho.position.ewyQty, '0'), 0);
    assert.equal(cmp(ho.position.koruQty, '40'), 0);
    await ctx.engine.refreshMarket(signal());
    return ctx;
  };

  // 1. 全平兜底 KORU 尾单连续 IOC 零成交耗尽重试
  const zeroTail = await seedKoruOnlyOpen();
  for (let i = 0; i < 5; i++) {
    zeroTail.fake.iocOutcomeQueue.push({ instId: OKX_KORU_INST_ID, side: 'buy', mode: 'zero' });
  }
  const zp = await zeroTail.engine.previewClose({
    fullClose: true,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const zr = await zeroTail.engine.executeClose({ previewId: zp.previewId }, 'req-bp13-zero', 'sess-1', signal());
  assert.equal(zr.job.status, 'attention', '全平 KORU 尾单零成交耗尽重试绝不可静默标 completed');
  assert.equal(zr.position.status, 'attention');
  assert.equal(cmp(zr.position.koruQty, '40'), 0);
  assert.ok(zeroTail.alerts.some(a => a.category === 'exdiv-arb-fault'), '尾单零成交失败必须触发 exdiv-arb-fault 告警');
  assert.equal(
    zeroTail.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_KORU_INST_ID).length,
    3,
    '全平尾单须执行有界重试（3 次）后再转 attention',
  );

  // 2. 全平兜底 KORU 尾单连续 IOC 部分成交耗尽重试仍留残仓
  const partialTail = await seedKoruOnlyOpen();
  for (let i = 0; i < 5; i++) {
    partialTail.fake.iocOutcomeQueue.push({ instId: OKX_KORU_INST_ID, side: 'buy', mode: 'partial', partialRatio: 0.2 });
  }
  const pp = await partialTail.engine.previewClose({
    fullClose: true,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const pr = await partialTail.engine.executeClose({ previewId: pp.previewId }, 'req-bp13-partial', 'sess-1', signal());
  assert.equal(pr.job.status, 'attention', '全平 KORU 尾单部分成交耗尽仍有余量绝不可静默标 completed');
  assert.equal(pr.position.status, 'attention');
  assert.ok(cmp(pr.position.koruQty, '0') > 0 && cmp(pr.position.koruQty, '40') < 0, '应准确扣除已部分平掉的 KORU 并保留余量');
  assert.ok(partialTail.alerts.some(a => a.category === 'exdiv-arb-fault'), '尾单部分成交未清必须触发 exdiv-arb-fault 告警');
  assert.equal(
    partialTail.fake.callsFor('POST /api/v5/trade/order').filter(c => c.body?.instId === OKX_KORU_INST_ID).length,
    3,
  );
});

test('B-P1-4：残腿失衡在缺新鲜指数价时 reconcile 仍保持 attention（fail-closed）', async t => {
  const ctx = await createReadyEngine(t);
  ctx.fake.koruIocMode = 'partial';
  ctx.fake.koruIocPartialRatio = 0.2;
  ctx.fake.koruIocPartialCount = 10;

  const prev = await ctx.engine.previewOpen({
    totalNotionalUsd: 8_000, // EWY 60 股，目标 KORU 40 张，IOC 部分成交留下严重失衡双腿
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const opened = await ctx.engine.executeOpen({ previewId: prev.previewId }, 'req-bp14-open', 'sess-1', signal());
  assert.equal(opened.position.status, 'attention');
  assert.ok(cmp(opened.position.ewyQty, '60') === 0 && cmp(opened.position.koruQty, '0') > 0 && cmp(opened.position.koruQty, '35') < 0);

  // 令 KORU 指数价缺失，reconcile 绝不可 fail-open 清除 attention
  ctx.fake.indexFaults[OKX_KORU_ULY] = 'missing';
  const rec = await ctx.engine.reconcile('req-bp14-rec', 'sess-1', signal());
  assert.equal(rec.resolved, false, '双腿均非零但缺新鲜指数价时 reconcile 必须 fail-closed 不可恢复 open');
  assert.equal(rec.position.status, 'attention');
});

test('B-P1-5：切换另一 UID 账户后调 reconcile / handoff 必抛 409 uid_mismatch 且不抹平原持仓', async t => {
  let activeUid = FAKE_OKX_UID;
  const ctx = await createReadyEngine(t, {
    engineOverrides: {
      nativeOkxAccount: () => ({
        credentials: { ...FAKE_OKX_CREDENTIALS },
        uid: activeUid,
        accountMode: 'cross',
        savedAt: new Date(Date.UTC(2026, 11, 22, 16, 0, 0)).toISOString(),
      }),
    },
  });

  // 切到 native 账户 A（FAKE_OKX_UID）开仓并进入 attention
  const cfg0 = ctx.engine.stateView().config;
  ctx.engine.saveConfig({ expectedRevision: cfg0.revision, config: { accountSource: 'native' } }, 'req-bp15-src', 'sess-1');
  ctx.fake.koruIocMode = 'zero';
  await ctx.engine.refreshMarket(signal());
  const prev = await ctx.engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await ctx.engine.executeOpen({ previewId: prev.previewId }, 'req-bp15-open', 'sess-1', signal());
  assert.equal(ctx.engine.stateView().position.status, 'attention');

  // 模拟外部将 native 账户替换为另一空仓账户 B（9900223344）
  activeUid = '9900223344';
  ctx.fake.uid = '9900223344';
  ctx.fake.setPosition(OKX_EWY_INST_ID, 'long', '0');
  ctx.fake.setPosition(OKX_KORU_INST_ID, 'short', '0');

  await assert.rejects(
    () => ctx.engine.reconcile('req-bp15-rec', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'uid_mismatch',
    '跨 UID 调 reconcile 必须抛 409 uid_mismatch',
  );
  await assert.rejects(
    () => ctx.engine.handoff({ mode: 'flat_confirm', confirmed: true }, 'req-bp15-ho', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'uid_mismatch',
    '跨 UID 调 handoff 必须抛 409 uid_mismatch',
  );

  const after = ctx.engine.stateView();
  assert.equal(after.position.status, 'attention', '跨 UID 拦截后原持仓不得被篡改或归零');
  assert.equal(cmp(after.position.ewyQty, '60'), 0);
});

test('F-P1-1：400/409 确定性业务拒绝落盘 tradeRequest.state=rejected，换新 requestId 可立即重试成功', async t => {
  const { fake, engine } = await createReadyEngine(t);

  // 1. preview_expired -> state === 'rejected' -> 换新 requestId 立即成功
  await assert.rejects(
    () => engine.executeOpen({ previewId: 'okp-open-nonexistent' }, 'req-fp11-open-rej', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'preview_expired',
  );
  const openRejRec = engine.tradeRequest('req-fp11-open-rej', 'sess-1');
  assert.ok(openRejRec !== null && openRejRec.state === 'rejected', 'preview_expired 拒绝须落盘 tradeRequest.state=rejected');

  const prev = await engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const openOk = await engine.executeOpen({ previewId: prev.previewId }, 'req-fp11-open-ok', 'sess-1', signal());
  assert.equal(openOk.job.status, 'completed');
  assert.equal(engine.tradeRequest('req-fp11-open-ok', 'sess-1')?.state, 'accepted');

  // 2. config_revision_conflict -> state === 'rejected' -> 换新 requestId 立即成功
  assert.throws(
    () => engine.saveConfig({ expectedRevision: 999, config: { slippageBp: 45 } }, 'req-fp11-cfg-rej', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'config_revision_conflict',
  );
  assert.equal(engine.tradeRequest('req-fp11-cfg-rej', 'sess-1')?.state, 'rejected');

  const curRev = engine.stateView().config.revision;
  const cfgOk = engine.saveConfig({ expectedRevision: curRev, config: { slippageBp: 45 } }, 'req-fp11-cfg-ok', 'sess-1');
  assert.equal(cfgOk.slippageBp, 45);
  assert.equal(engine.tradeRequest('req-fp11-cfg-ok', 'sess-1')?.state, 'accepted');

  // 3. handoff_open_orders -> state === 'rejected' -> 清挂单后换新 requestId 立即成功
  fake.addForeignOrder(OKX_EWY_INST_ID, 'foreignOrdFp11');
  await assert.rejects(
    () => engine.handoff({ mode: 'sync_remote', confirmed: true }, 'req-fp11-ho-rej', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'handoff_open_orders',
  );
  assert.equal(engine.tradeRequest('req-fp11-ho-rej', 'sess-1')?.state, 'rejected');

  fake.foreignPendingOrders = [];
  const hoOk = await engine.handoff({ mode: 'sync_remote', confirmed: true }, 'req-fp11-ho-ok', 'sess-1', signal());
  assert.equal(hoOk.mode, 'sync_remote');
  assert.equal(engine.tradeRequest('req-fp11-ho-ok', 'sess-1')?.state, 'accepted');
});

test('F-P2-4 & B-P2-5：handoff 审计备注写入 job.summary；stateView 与写回执对 bindingUid 打码脱敏且内部 l205Claims 保持原 UID', async t => {
  const { fake, engine } = await createReadyEngine(t);

  const prev = await engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const opened = await engine.executeOpen({ previewId: prev.previewId }, 'req-mask-open', 'sess-1', signal());

  // B-P2-5：写回执与 stateView 绝不暴露明文 UID，内部 l205Claims 保持完整原 UID
  assert.equal(JSON.stringify(opened).includes(FAKE_OKX_UID), false, 'executeOpen 回执不得暴露明文 UID');
  assert.notEqual(opened.position.bindingUid, FAKE_OKX_UID);
  assert.notEqual(opened.job.bindingUid, FAKE_OKX_UID);

  const st = engine.stateView();
  assert.equal(JSON.stringify(st).includes(FAKE_OKX_UID), false, 'stateView 不得暴露明文 UID');
  assert.ok(st.position.bindingUid !== null && st.position.bindingUid !== FAKE_OKX_UID);
  assert.ok(st.recentJobs.length > 0 && st.recentJobs.every(j => j.bindingUid !== FAKE_OKX_UID));
  assert.equal(engine.l205Claims().uid, FAKE_OKX_UID, '内部 l205Claims().uid 必须保留完整原 UID');

  // F-P2-4：handoff 传入可选 note 并进入 job.summary（且回执同样脱敏）
  fake.setPosition(OKX_EWY_INST_ID, 'long', '0');
  fake.setPosition(OKX_KORU_INST_ID, 'short', '0');
  const auditNote = '已在 OKX 人工清仓并核对零挂单 #audit-42';
  const hoRes = await engine.handoff(
    { mode: 'flat_confirm', confirmed: true, note: auditNote },
    'req-note-ho',
    'sess-1',
    signal(),
  );
  assert.ok(hoRes.job.summary.includes(auditNote), `handoff note 须写入 job.summary，实得：${hoRes.job.summary}`);
  assert.equal(JSON.stringify(hoRes).includes(FAKE_OKX_UID), false, 'handoff 回执不得暴露明文 UID');
});

test('RB2-P0-1：IOC 非终态撤单后同步成交明细失败须置 uncertain，后续 reconcile 完整补记成交', async t => {
  const { fake, engine } = await createReadyEngine(t);
  fake.koruIocMode = 'non_ioc_live';

  let failKoruFills = true;
  let injectedKoruOrdId: string | null = null;
  const baseFetch = fake.fetch;
  fake.fetch = async (url, init) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET' && u.pathname === '/api/v5/trade/fills' && injectedKoruOrdId && u.searchParams.get('ordId') === injectedKoruOrdId && failKoruFills) {
      return new Response('simulated fills 500 after non-terminal IOC cancel', { status: 500 });
    }
    const res = await baseFetch(url, init);
    if (method === 'POST' && u.pathname === '/api/v5/trade/cancel-order') {
      const body = JSON.parse(String(init.body ?? '{}')) as { instId?: string; clOrdId?: string; ordId?: string };
      if (body.instId === OKX_KORU_INST_ID) {
        const entry = (body.clOrdId ? fake.orders.get(body.clOrdId) : undefined)
          ?? Array.from(fake.orders.values()).find(o => o.row.ordId === body.ordId);
        if (entry) {
          injectedKoruOrdId = String(entry.row.ordId ?? '');
          entry.row.state = 'canceled';
          entry.row.accFillSz = '15';
          entry.row.avgPx = '50.000';
          entry.row.fillPx = '50.000';
          entry.row.fee = '-0.375';
          fake.fills.push({
            instType: 'SWAP',
            instId: OKX_KORU_INST_ID,
            ordId: entry.row.ordId,
            clOrdId: entry.row.clOrdId,
            tradeId: '9999001',
            billId: '9999001',
            side: 'sell',
            posSide: entry.row.posSide,
            execType: 'T',
            fillPx: '50.000',
            fillSz: '15',
            fee: '-0.375',
            feeCcy: 'USDT',
            ts: String(fake.clock),
          });
          fake.setPosition(OKX_KORU_INST_ID, 'short', '15');
        }
      }
    }
    return res;
  };

  const prev = await engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  const opened = await engine.executeOpen({ previewId: prev.previewId }, 'req-rb2p01-open', 'sess-1', signal());
  assert.ok(injectedKoruOrdId !== null, '前置条件：应已命中 KORU 撤单并注入 15 张成交');
  assert.equal(opened.position.status, 'attention');
  assert.equal(cmp(opened.position.koruQty, '0'), 0, 'fills 同步失败时不得错误入账 0 成交终态');

  const koruOrder = engine.stateView().recentJobs[0]?.orders.find(o => o.instId === OKX_KORU_INST_ID);
  assert.ok(koruOrder, '应存在 KORU 委托记录');
  assert.equal(koruOrder.status, 'uncertain', 'fills 同步失败后订单必须保持 uncertain 以供 reconcile 核单');

  failKoruFills = false;
  const rec = await engine.reconcile('req-rb2p01-rec', 'sess-1', signal());
  assert.equal(cmp(rec.position.koruQty, '15'), 0, '后续 reconcile 必须补齐 15 张 KORU 实际成交');
  const afterOrder = engine.stateView().recentJobs
    .find(j => j.id === opened.job.id)
    ?.orders.find(o => o.instId === OKX_KORU_INST_ID);
  assert.equal(afterOrder?.status, 'canceled');
  assert.equal(cmp(afterOrder?.filledSz ?? '0', '15'), 0);
});

test('RB2-P0-2：撤单前瞬时 DB 写错触发 ledgerBlocked 后仍完成撤单，且绝不续发重挂或对冲新单', async t => {
  const dir = makeTempDir('tp-okx-koru-rb2p02-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const rawStore = openOkxKoruStore(dir);
  let failPreCancelOnce = true;
  let injectedCancelingFail = false;
  const wrappedStore = {
    ...rawStore,
    recordOrderProgress(order: Parameters<typeof rawStore.recordOrderProgress>[0], job?: Parameters<typeof rawStore.recordOrderProgress>[1]) {
      if (failPreCancelOnce && order.status === 'canceling') {
        failPreCancelOnce = false;
        injectedCancelingFail = true;
        throw new Error('simulated transient sqlite busy before cancel');
      }
      return rawStore.recordOrderProgress(order, job);
    },
  };

  const engine = createOkxKoruEngine({
    dataDir: dir,
    store: wrappedStore,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    pendingLagRetryDelayMs: 50,
    sleep: async (ms, sig) => {
      if (sig?.aborted) throw new Error('aborted');
      fake.clock += ms;
    },
  });
  t.after(() => { engine.close(); rawStore.close(); removeTempDir(dir); });

  await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  const cfg0 = engine.stateView().config;
  engine.saveConfig(
    { expectedRevision: cfg0.revision, config: { makerOrderTimeoutMs: 500 } },
    'req-rb2p02-cfg',
    'sess-1',
  );
  fake.ewyFillMode = 'partial_rest';
  fake.ewyPartialRatio = 0.5;
  fake.ewyPartialCount = 1;

  await engine.refreshMarket(signal());
  const prev = await engine.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());

  await assert.rejects(
    () => engine.executeOpen({ previewId: prev.previewId }, 'req-rb2p02-open', 'sess-1', signal()),
    (err: unknown) => err instanceof ContractError && err.status === 500 && err.code === 'ledger_blocked',
    '撤单前写错触发 ledgerBlocked 后必须立刻中止并抛出 ledger_blocked',
  );
  assert.equal(injectedCancelingFail, true, '前置条件：须实际命中撤单前 canceling 写盘异常');
  assert.equal(fake.count('POST /api/v5/trade/cancel-order'), 1, '撤单仍须完成，避免活单遗留盘口');
  assert.equal(fake.count('POST /api/v5/trade/order'), 1, 'ledgerBlocked 激活后绝不得续发重挂单或 KORU 对冲单');
  assert.equal(engine.stateView().ledgerBlocked, true);
});

test('RF2-P1-1：ewyQty=0 且 koruQty>0 活跃持仓按比例退出（closeRatio=0.5）真实下达只减 KORU IOC 平空单', async t => {
  const dir = makeTempDir('tp-okx-koru-rf2p11-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const store = openOkxKoruStore(dir);
  const engine = createOkxKoruEngine({
    dataDir: dir,
    store,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
  });
  t.after(() => { engine.close(); store.close(); removeTempDir(dir); });

  await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());

  fake.setPosition(OKX_KORU_INST_ID, 'short', '10');
  const ledger = store.getLedgerState();
  ledger.position = {
    ...ledger.position,
    status: 'open',
    bindingUid: FAKE_OKX_UID,
    accountSource: 'dedicated',
    posMode: 'one-way',
    ewyQty: '0',
    koruQty: '10',
    openedAt: fake.clock - 60_000,
    updatedAt: fake.clock - 60_000,
  };
  store.saveLedgerState(ledger);

  await engine.refreshMarket(signal());

  const prev = await engine.previewClose({
    fullClose: false,
    closeRatio: 0.5,
    sliceEwyNotionalUsd: 5_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  assert.equal(prev.fullClose, false);
  assert.equal(cmp(prev.ewyCloseQty, '0'), 0);
  assert.equal(cmp(prev.koruEstCloseQty, '5'), 0);

  const closed = await engine.executeClose({ previewId: prev.previewId }, 'req-rf2p11-close', 'sess-1', signal());
  assert.equal(closed.job.status, 'completed');
  const orderCalls = fake.callsFor('POST /api/v5/trade/order');
  assert.equal(orderCalls.length, 1, '单腿 KORU 按比例退出必须真实下达 1 笔 KORU 只减平空单');
  assert.equal(orderCalls[0]!.body?.instId, OKX_KORU_INST_ID);
  assert.equal(orderCalls[0]!.body?.side, 'buy');
  assert.equal(orderCalls[0]!.body?.ordType, 'ioc');
  assert.equal(orderCalls[0]!.body?.reduceOnly, true);
  assert.equal(cmp(String(orderCalls[0]!.body?.sz ?? '0'), '5'), 0);
  assert.equal(closed.position.status, 'open');
  assert.equal(cmp(closed.position.ewyQty, '0'), 0);
  assert.equal(cmp(closed.position.koruQty, '5'), 0);
});
