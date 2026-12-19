// Entropy 真实成交、实扣手续费与账户费率采集测试（docs/dexspread.md 第 17 节）。
// 覆盖：解析校验、负手续费、非 USDC 隔离、满页二分与有界上限（L093）、坏行不推游标、HYPE 历史价回填、cloid 关联、账户隔离与脱敏（D4）、并发与路由。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { withTempDir } from './helpers/temp-dir.ts';
import { ENTROPY_COST_SYNC_KEY, ENTROPY_MAX_REBATE_RATE, ENTROPY_REFERRER_REBATE_RATE, ENTROPY_T3_REBATE_RATE, ENTROPY_T3_SELF_REBATE_RATE, accountHashOf, createEntropyCostCollector, entropyMakerExchangeFeeBps, entropyTier3Fee, entropyTier3MakerFee, parseEntropyFills, parseHypeHourlyCandles, parseHypeMid, parseHyperliquidUserFees } from '../src/varlighter/entropy-cost.ts';
import { openVarLighterStore } from '../src/varlighter/store.ts';
import { localDexForward, openVarLighter, varLighterViews } from '../src/dex/host.ts';
import type { MarketSpec } from '../src/varlighter/model.ts';
import type { EntropyCostView } from '../src/varlighter/views.ts';

const T0 = Date.parse('2026-11-27T12:00:00Z');
const ADDR_A = '0x2222222222222222222222222222222222222222';
const ADDR_B = '0x1111111111111111111111111111111111111111';

const MARKET_SNDK: MarketSpec = {
  venue: 'entropy', symbol: 'SNDK', name: '', id: 2, coin: 'io:SNDK', mark: 100, index: 100, fundingHourly: 0,
  sizeDecimals: 2, priceDecimals: 4, minBase: 0, minQuote: 10, takerFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled',
};

const fillRow = (tid: number, extra: Record<string, unknown> = {}) => ({
  coin: 'io:SNDK', px: '100', sz: '1', side: 'B', time: T0 - 60_000, oid: tid + 1000, tid,
  crossed: true, fee: '0.00864', feeToken: 'USDC', dir: 'Open Long', closedPnl: '0', builderFee: '0',
  ...extra,
});

test('解析器：过滤非 io 标的、支持负手续费、坏行计入 invalidCount 不静默跳过', () => {
  const fees = parseHyperliquidUserFees({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0.05' } });
  assert.deepEqual(fees, { userCrossRate: 0.00045, userAddRate: 0.00015, referralDiscount: 0.04, stakingDiscount: 0.05 });
  assert.equal(parseHypeMid({ HYPE: '66.12', BTC: '98000' }), 66.12);
  assert.equal(parseHypeMid({ HYPE: '0' }), null);
  const candles = parseHypeHourlyCandles([{ t: T0 - 3_600_000, c: '65.5' }, { t: T0, c: '66.0' }]);
  assert.equal(candles.get(T0 - 3_600_000), 65.5);

  const parsed = parseEntropyFills([
    { coin: 'BTC', tid: 1, oid: 1, time: T0, side: 'B', px: '90000', sz: '0.1', fee: '4', feeToken: 'USDC', crossed: true },
    fillRow(10, { crossed: false, fee: '-0.002', builderFee: undefined }), // Maker 负返佣合法
    fillRow(11, { fee: 'bad-num' }), // 坏行
    { coin: '', tid: 12 }, // 缺 coin
  ]);
  assert.equal(parsed.totalReturned, 4);
  assert.equal(parsed.invalidCount, 2);
  assert.equal(parsed.fills.length, 1);
  assert.deepEqual([parsed.fills[0]!.tid, parsed.fills[0]!.feeUsd, parsed.fills[0]!.builderFeeUsd], [10, -0.002, 0]);
});

const withStore = <T>(prefix: string, fn: (store: ReturnType<typeof openVarLighterStore>, dir: string) => T): T => withTempDir(prefix, dir => {
  const store = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
  let asyncResult = false;
  try {
    const result = fn(store, dir);
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      asyncResult = true;
      return Promise.resolve(result).finally(() => store.close()) as T;
    }
    return result;
  } finally { if (!asyncResult) store.close(); }
});

test('采集、去重、关联 cloid、历史 HYPE K 线回填、非 USDC 隔离与隐私保护', () => withStore('tp-entropy-cost-', async store => {
  let clock = T0;
  let currentAddress: string | null = ADDR_A;
  const requests: { type: string; body: Record<string, unknown> }[] = [];
  const logs: string[] = [];

  const oldTime = T0 - 2 * 3_600_000;
  const recentTime = T0 - 2 * 60_000;
  const cloid = '0x0000000000000000000000000000007b';
  store.saveEntropyOrderLink({
    cloid, accountHash: accountHashOf(ADDR_A), positionId: 'live-1', purpose: 'open',
    coin: 'io:SNDK', assumedFeeBps: 0.2, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', at: recentTime,
  });

  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    requests.push({ type: String(body.type), body });
    if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0' } });
    if (body.type === 'allMids') return Response.json({ HYPE: '66.0' });
    if (body.type === 'candleSnapshot') return Response.json([{ t: Math.floor(oldTime / 3_600_000) * 3_600_000, c: '64.0' }]);
    if (body.type === 'userFillsByTime') {
      return Response.json([
        fillRow(101, { time: oldTime, px: '100', sz: '10', fee: '0.0864', feeToken: 'USDC' }), // 外部历史单：$1000, fee=0.0864, HYPE=64
        fillRow(102, { time: recentTime, px: '100', sz: '5', fee: '0.0432', feeToken: 'USDC', cloid }), // 本平台实盘单：$500, fee=0.0432, HYPE=66
        fillRow(103, { time: recentTime, px: '100', sz: '2', fee: '0.001', feeToken: 'HYPE', crossed: false }), // 非 USDC 计费
        { coin: 'BTC', tid: 104, oid: 1, time: recentTime, side: 'B', px: '90000', sz: '0.1', fee: '4', feeToken: 'USDC', crossed: true },
      ]);
    }
    throw new Error('unexpected ' + body.type);
  };

  try {
    const collector = createEntropyCostCollector({
      store, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signalFor: () => AbortSignal.timeout(1000),
      entropyAccount: () => currentAddress, assumedFeeBps: () => 0.2, markets: () => [MARKET_SNDK], log: line => logs.push(line),
    });

    // 并发调用只发一轮请求
    const [r1, r2] = await Promise.all([collector.sync(false), collector.sync(false)]);
    assert.deepEqual([r1.added, r2.added, r1.ok], [3, 3, true]);
    assert.equal(requests.filter(r => r.type === 'userFillsByTime').length, 1);

    // 防抖测试：5 秒内重复手动同步不发网路请求
    clock += 2_000;
    const beforeReqs = requests.length;
    await collector.sync(true);
    await collector.sync(true);
    assert.ok(requests.length > beforeReqs);
    const afterFirstManual = requests.length;
    await collector.sync(true);
    assert.equal(requests.length, afterFirstManual, '5 秒防抖生效');

    const view = collector.view(T0 - 86_400_000, T0 + 10_000, 50);
    assert.equal(view.configured, true);
    assert.equal(view.summary.fills, 3);
    assert.deepEqual([view.summary.platformFills, view.summary.externalFills, view.summary.nonUsdcFeeCount], [1, 2, 1]);
    assert.ok(Math.abs(view.summary.notionalUsd - 1700) < 1e-6);
    assert.ok(Math.abs(view.summary.usdcFeeUsd - 0.1296) < 1e-9);
    // actualFeeBps 严格同口径只按 USDC 成交分母 $1500 计算：0.1296 / 1500 * 10000 = 0.864
    assert.ok(Math.abs(view.summary.actualFeeBps! - 0.864) < 1e-6);
    assert.ok(Math.abs(view.estimatedExchangeFeeBps! - 0.864) < 1e-6);
    // HYPE 加权均价：(1000*64 + 700*66) / 1700 = 64.8235...
    assert.ok(Math.abs(view.summary.weightedHypePriceUsd! - (64000 + 46200) / 1700) < 1e-6);
    const liveFill = view.fills.find(f => f.tid === 102)!;
    assert.deepEqual([liveFill.livePositionId, liveFill.livePurpose, liveFill.hypePriceUsd], ['live-1', 'open', 66]);
    assert.equal(view.fills.find(f => f.tid === 101)!.hypePriceUsd, 64);

    // 账户隔离 & 隐私核对（D4）
    assert.doesNotMatch(JSON.stringify(view), new RegExp(ADDR_A.slice(2), 'i'));
    currentAddress = ADDR_B;
    assert.equal(collector.view().summary.fills, 0, '切换到另一账户看不到原账户成交');
    currentAddress = null;
    const unconfigured = collector.view();
    assert.equal(unconfigured.configured, false);
    assert.equal((await collector.sync(false)).configured, false);
  } finally {}
}));

test('L093 分页满页拆分、请求上限游标安全与坏行不推游标，报错脱敏', () => withStore('tp-entropy-l093-', async store => {
  let clock = T0;
  const logs: string[] = [];
  let mode: 'split' | 'overflow' | 'invalid' | 'error' = 'split';
  const windows: [number, number][] = [];

  const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number; endTime?: number };
    if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
    if (body.type === 'allMids') return Response.json({ HYPE: '66' });
    if (body.type === 'candleSnapshot') return Response.json([]);
    if (body.type === 'userFillsByTime') {
      const start = body.startTime!, end = body.endTime!;
      windows.push([start, end]);
      if (mode === 'error') throw new Error(`failed for ${ADDR_A}`);
      if (mode === 'invalid') return Response.json([fillRow(1, { time: end }), fillRow(2, { px: 'bad' })]);
      if (mode === 'overflow') return Response.json(Array.from({ length: 2000 }, (_, i) => ({ coin: 'ETH', tid: i })));
      // split 模式：如果窗口 > 10 天则返回 2000 条非 io + 1 条 io，触发二分拆半；拆分后完整返回
      if (end - start > 16 * 86_400_000) {
        return Response.json([...Array.from({ length: 1999 }, (_, i) => ({ coin: 'BTC', tid: 5000 + i })), fillRow(9001, { time: end - 1000 })]);
      }
      return Response.json([fillRow(start < T0 - 15 * 86_400_000 ? 9002 : 9003, { time: end - 500 })]);
    }
    return Response.json({});
  };

  try {
    const collector = createEntropyCostCollector({
      store, fetchImpl: fetchImpl as typeof fetch, now: () => clock, signalFor: () => AbortSignal.timeout(1000),
      entropyAccount: () => ADDR_A, assumedFeeBps: () => 0.2, markets: () => [MARKET_SNDK], log: line => logs.push(line),
    });

    // 1) split：30 天窗口拆半后一次同步拉全，写入 3 条唯一 io 成交并推进游标
    const resSplit = await collector.sync(false);
    assert.deepEqual([resSplit.ok, resSplit.incomplete, resSplit.added], [true, false, 3]);
    assert.equal(windows.length, 3, '1 次满页 + 2 个半窗口');

    // 2) invalid：遇到坏行时不推进游标（先推进时钟，观察 cursorMs 未变）
    clock += 10 * 60_000;
    const beforeInvalid = store.state<Record<string, { cursorMs: number }>>('entropy_cost_sync')![accountHashOf(ADDR_A)]!.cursorMs;
    mode = 'invalid';
    const resInvalid = await collector.sync(true);
    assert.deepEqual([resInvalid.ok, resInvalid.incomplete, resInvalid.added], [false, true, 1], '有效条仍保留，坏行标 incomplete');
    assert.equal(store.state<Record<string, { cursorMs: number }>>('entropy_cost_sync')![accountHashOf(ADDR_A)]!.cursorMs, beforeInvalid, '坏行绝不推进游标');

    // 3) overflow：最多发 5 次请求即停（有界），标记 incomplete，不推进游标
    clock += 10_000;
    mode = 'overflow';
    windows.length = 0;
    const resOver = await collector.sync(true);
    assert.deepEqual([resOver.ok, resOver.incomplete, windows.length], [false, true, 5]);

    // 4) error：报错绝对不包含地址明文
    clock += 10_000;
    mode = 'error';
    const resErr = await collector.sync(true);
    assert.equal(resErr.ok, false);
    assert.doesNotMatch(resErr.error ?? '', new RegExp(ADDR_A.slice(2), 'i'));
    assert.doesNotMatch(logs.join('\n'), new RegExp(ADDR_A.slice(2), 'i'));
  } finally {}
}));

test('host 路由与参数校验：GET entropy-cost / POST entropy-cost/sync', () => withTempDir('tp-entropy-host-', async dir => {
  const holder = openVarLighter(dir, {
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { type?: string } : {};
      if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0' } });
      if (body.type === 'allMids') return Response.json({ HYPE: '66.1' });
      if (body.type === 'userFillsByTime') return Response.json([fillRow(777)]);
      return Response.json({});
    }) as typeof fetch,
    accounts: () => ({ accounts: { entropy: { address: ADDR_A } }, problem: null }),
    now: () => T0,
  }, () => {});
  const forward = localDexForward(varLighterViews(holder));
  try {
    const syncAns = await forward.page({ method: 'POST', path: 'entropy-cost/sync', query: [], body: {} });
    assert.equal(syncAns.status, 200);
    assert.equal((syncAns.body as { added: number }).added, 1);

    const viewAns = await forward.page({ method: 'GET', path: 'entropy-cost', query: [['from', '0'], ['to', String(T0)], ['limit', '10']] });
    assert.equal(viewAns.status, 200);
    const body = viewAns.body as EntropyCostView;
    assert.equal(body.summary.fills, 1);
    assert.equal(body.fills[0]!.tid, 777);

    assert.equal((await forward.page({ method: 'GET', path: 'entropy-cost', query: [['limit', '0']] })).status, 400);
    assert.equal((await forward.page({ method: 'GET', path: 'entropy-cost', query: [['from', String(T0)], ['to', '10']] })).status, 400);
    assert.equal((await forward.page({ method: 'GET', path: 'entropy-cost', query: [['account', 'entropy_scalp']] })).status, 200);
    assert.equal((await forward.page({ method: 'GET', path: 'entropy-cost', query: [['account', 'other']] })).status, 400);
  } finally { holder.engine?.close(); }
}));

test('P1/P2/P3 修复回归：手动限时返回 pending、跨轮满页二分推进、局部失败不覆盖费率快照、大小写 cloid 与空假设回退目录费率', () => withStore('tp-entropy-fix-', async store => {
  let clock = T0;
  let scenario: 'dense-split' | 'slow-manual' | 'fees-fail' | 'hype-missing' | 'backfill-hype' = 'dense-split';
  let assumed: number | null = null;
  const startDay = T0 - 30 * 86_400_000;
  const denseCutoff = startDay + 3_600_000; // 只在头 1 小时（< 30d/16 = 45h）内超过 2000 条，验证必须跨轮缩小 probeEndMs 才能完成
  const cloidLower = '0x00000000000000000000000000000abc';
  store.saveEntropyOrderLink({
    cloid: cloidLower.toUpperCase().replace('0X', '0x'),
    accountHash: accountHashOf(ADDR_A), positionId: 'live-upper', purpose: 'close',
    coin: 'io:SNDK', assumedFeeBps: null, catalogFeeBps: 0.9, deployerFeeScale: 1, growthMode: 'enabled', at: T0 - 300_000,
  });

  const fetchImpl = async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number; endTime?: number };
    if (body.type === 'userFees') {
      if (scenario === 'fees-fail') throw new Error('userFees down');
      return Response.json({ userCrossRate: '0.00045', userAddRate: '-0.00010', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0' } });
    }
    if (body.type === 'allMids') {
      if (scenario === 'slow-manual') await new Promise(resolve => setTimeout(resolve, 120));
      if (scenario === 'fees-fail') return Response.json({ HYPE: '72.0' }); // userFees 失败但 HYPE 涨 >1% 触发新快照
      if (scenario === 'hype-missing') return Response.json({ BTC: '99000' }); // 无 HYPE 价格，验证随后重拉能回填
      return Response.json({ HYPE: '68.5' });
    }
    if (body.type === 'candleSnapshot') return Response.json([{ t: Math.floor((startDay + 1000) / 3_600_000) * 3_600_000, c: '60.0' }]);
    if (body.type === 'userFillsByTime') {
      const start = body.startTime!, end = body.endTime!;
      if (scenario === 'dense-split') {
        if (end - start > 86_400_000 && start <= denseCutoff) {
          return Response.json(Array.from({ length: 2000 }, (_, i) => ({ coin: 'ETH', tid: 10_000 + i })));
        }
        if (start <= denseCutoff && end >= startDay) {
          return Response.json([fillRow(8001, { time: startDay + 1000, px: '100', sz: '2', fee: '0.01728', feeToken: 'USDC' })]);
        }
        return Response.json([
          fillRow(8002, { time: T0 - 120_000, px: '100', sz: '3', fee: '0.02592', feeToken: 'USDC', cloid: '0X00000000000000000000000000000ABC' }),
          fillRow(8003, { time: T0 - 60_000, px: '100', sz: '1', fee: '0.002', feeToken: 'HYPE' }),
        ]);
      }
      if (scenario === 'fees-fail') {
        return Response.json([fillRow(8004, { time: T0 + 10_000, px: '100', sz: '1', fee: '0.00864', feeToken: 'USDC' })]);
      }
      if (scenario === 'hype-missing' || scenario === 'backfill-hype') {
        return Response.json([fillRow(8005, { time: T0 + 20_000, px: '100', sz: '1', fee: '0.00864', feeToken: 'USDC' })]);
      }
      return Response.json([fillRow(8006, { time: T0 + 30_000, px: '100', sz: '1', fee: '0.00864', feeToken: 'USDC' })]);
    }
    return Response.json({});
  };

  try {
    const collector = createEntropyCostCollector({
      store, fetchImpl: fetchImpl as typeof fetch, now: () => clock,
      signalFor: () => AbortSignal.timeout(1000), manualWaitMs: 30,
      entropyAccount: () => ADDR_A, assumedFeeBps: () => assumed, markets: () => [MARKET_SNDK],
    });

    // 1) 跨轮满页二分推进：第 1 轮持久化 pendingQueue 与 probeStartMs/probeEndMs，后续几轮持续排空直至 cursorMs 推进到 tNow
    let rDense = await collector.sync(false);
    assert.equal(rDense.incomplete, true);
    const syncAfter1 = store.state<Record<string, { cursorMs: number; probeEndMs: number | null; probeStartMs: number | null; pendingQueue?: [number, number][] | null }>>('entropy_cost_sync')![accountHashOf(ADDR_A)]!;
    assert.ok(syncAfter1.probeEndMs !== null && syncAfter1.probeEndMs - startDay < 86_400_000);
    assert.equal(syncAfter1.probeStartMs, startDay);
    let denseAdded = rDense.added;
    for (let i = 0; i < 4 && rDense.incomplete; i++) {
      clock += 60_000;
      rDense = await collector.sync(false);
      denseAdded += rDense.added;
    }
    assert.deepEqual([rDense.ok, rDense.incomplete, denseAdded], [true, false, 3]);
    const syncAfter2 = store.state<Record<string, { cursorMs: number; probeEndMs: number | null; probeStartMs: number | null; pendingQueue?: [number, number][] | null }>>('entropy_cost_sync')![accountHashOf(ADDR_A)]!;
    assert.ok(syncAfter2.cursorMs >= T0);
    assert.deepEqual([syncAfter2.probeStartMs, syncAfter2.probeEndMs, syncAfter2.pendingQueue], [null, null, null]);

    // 验证大小写 cloid 关联成功 + 负 Maker userAddRate 解析 + 非 USDC 分母分离 + 空 assumedFeeBps 回退 catalogFeeBps
    const view = collector.view(0, T0 + 100_000, 50);
    assert.equal(view.snapshot?.userAddRate, -0.0001);
    assert.equal(view.summary.usdcNotionalUsd, 500, 'HYPE 计费成交不混入 USDC 分母');
    assert.equal(view.summary.notionalUsd, 600);
    assert.equal(view.fills.find(f => f.tid === 8002)!.livePositionId, 'live-upper');
    assert.ok(Math.abs(view.summary.assumedFeeUsd - 600 * 0.9 / 10_000) < 1e-9, '假设费率留空时外部与实盘成交均回退目录费率 0.9 bps');

    // 2) userFees 失败但 allMids 返回 72.0（触发新快照）：不得把已有 userCrossRate/userAddRate 覆盖为 null，成交留档保留费率
    scenario = 'fees-fail';
    clock += 60_000;
    const resFail = await collector.sync(false);
    assert.equal(resFail.added, 1);
    const viewAfterFail = collector.view(0, T0 + 200_000, 50);
    assert.equal(viewAfterFail.snapshot?.hypePriceUsd, 72);
    assert.equal(viewAfterFail.snapshot?.userCrossRate, 0.00045);
    assert.equal(viewAfterFail.snapshot?.userAddRate, -0.0001);
    assert.equal(store.entropyFillsAll(accountHashOf(ADDR_A), 0, T0 + 200_000).find(f => f.tid === 8004)!.hlCrossRate, 0.00045);

    // 3) allMids 缺失 HYPE 时入库为 null，恢复后在重叠窗内重新同步补写 hypePriceUsd 且不重复计 added（P3 #1）
    scenario = 'hype-missing';
    clock += 60_000;
    const resMissing = await collector.sync(false);
    assert.equal(resMissing.added, 1);
    assert.equal(collector.view(0, T0 + 200_000, 50).fills.find(f => f.tid === 8005)!.hypePriceUsd, null);
    scenario = 'backfill-hype';
    clock += 20_000;
    const resBackfill = await collector.sync(false);
    assert.equal(resBackfill.added, 0);
    assert.equal(collector.view(0, T0 + 200_000, 50).fills.find(f => f.tid === 8005)!.hypePriceUsd, 68.5);

    // 4) 手动同步超时返回 pending，不抛断链，且后台继续完成并通过 idle() 收尾落库
    scenario = 'slow-manual';
    clock += 10_000;
    const manualRes = await collector.sync(true);
    assert.deepEqual([manualRes.ok, manualRes.pending, manualRes.added], [true, true, 0]);
    await collector.idle();
    assert.equal(collector.view(0, T0 + 200_000, 50).summary.fills, 6);
  } finally {}
}));

test('P1/P2 终轮回归：cursorMs > 0 跨重叠窗多轮满页推进，以及停服中止与后台抛错保护', () => withStore('tp-entropy-cursor-', async store => {
  const hash = accountHashOf(ADDR_A);
  const c = T0;
  let clock = T0 + 48 * 3_600_000; // 48 小时后做增量拉取
  store.setState('entropy_cost_sync', { [hash]: { cursorMs: c, lastSyncAt: c, lastOkAt: c, incomplete: false, error: null } }, c);

  try {
    // 1) cursorMs > 0 时，60s 重叠窗内有 >= 2000 条（跨度 > 10s 即超限），验证多轮间 probeStartMs/probeEndMs 持续推进直至全部完成
    const tailFillTime = clock - 1_000;
    const fetchOverlap = async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number; endTime?: number };
      if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
      if (body.type === 'allMids') return Response.json({ HYPE: '66' });
      if (body.type === 'candleSnapshot') return Response.json([]);
      if (body.type === 'userFillsByTime') {
        const start = body.startTime!, end = body.endTime!;
        if (start <= c + 3_000 && end - start > 10_000) {
          return Response.json(Array.from({ length: 2000 }, (_, i) => ({ coin: 'ETH', tid: 30_000 + i })));
        }
        return Response.json(start <= tailFillTime && tailFillTime <= end ? [fillRow(9501, { time: tailFillTime })] : []);
      }
      return Response.json({});
    };
    const collector = createEntropyCostCollector({
      store, fetchImpl: fetchOverlap as typeof fetch, now: () => clock,
      signalFor: () => AbortSignal.timeout(1000), entropyAccount: () => ADDR_A,
      assumedFeeBps: () => 0.2, markets: () => [MARKET_SNDK],
    });

    // 连续多轮以内应当能跨越 c-60_000..c+3_000 并推进到 clock（旧逻辑在 pendingHead[1] <= c 时清零 probeEndMs 导致永远卡死）
    let finalRes = await collector.sync(false);
    let totalOverlapAdded = finalRes.added;
    for (let i = 0; i < 20 && finalRes.incomplete; i++) {
      const state = store.state<Record<string, { cursorMs: number; probeStartMs: number | null; probeEndMs: number | null }>>('entropy_cost_sync')![hash]!;
      assert.ok(state.probeEndMs !== null, `未完成第 ${i + 1} 轮不能清空 probeEndMs`);
      assert.ok(state.probeStartMs !== null && state.probeStartMs >= c - 60_000, '增量拆分须保留推进后的 probeStartMs');
      clock += 60_000;
      finalRes = await collector.sync(false);
      totalOverlapAdded += finalRes.added;
    }
    assert.deepEqual([finalRes.ok, finalRes.incomplete, totalOverlapAdded], [true, false, 1]);
    const finalState = store.state<Record<string, { cursorMs: number; probeStartMs: number | null; probeEndMs: number | null; pendingQueue?: [number, number][] | null }>>('entropy_cost_sync')![hash]!;
    assert.ok(finalState.cursorMs >= clock);
    assert.deepEqual([finalState.probeStartMs, finalState.probeEndMs, finalState.pendingQueue], [null, null, null]);

    // 2) stopSignal 已中止时 sync() 不应发起请求；手动超时提前返回 pending 后后台抛错不应导致 unhandledRejection
    const stop = new AbortController();
    let fetchCalls = 0;
    const logs: string[] = [];
    const failingStore = {
      ...store,
      setState: () => { throw new Error(`db busy ${ADDR_A}`); },
    };
    const safeCollector = createEntropyCostCollector({
      store: failingStore,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        fetchCalls++;
        const body = JSON.parse(String(init?.body)) as { type: string };
        if (body.type === 'allMids') await new Promise(resolve => setTimeout(resolve, 60));
        return Response.json(body.type === 'userFillsByTime' ? [] : {});
      }) as typeof fetch,
      now: () => clock,
      signalFor: () => AbortSignal.timeout(1000),
      stopSignal: stop.signal,
      manualWaitMs: 15,
      entropyAccount: () => ADDR_A,
      assumedFeeBps: () => 0.2,
      markets: () => [MARKET_SNDK],
      log: line => logs.push(line),
    });
    const pendingRes = await safeCollector.sync(true);
    assert.equal(pendingRes.pending, true);
    await safeCollector.idle(); // 后台 writeSync 抛错应被捕获记日志而非未捕获拒绝
    assert.ok(logs.some(line => line.includes('异常') && !line.includes(ADDR_A.slice(2))));

    stop.abort();
    const beforeAbort = fetchCalls;
    const afterAbort = await safeCollector.sync(false);
    assert.deepEqual([afterAbort.ok, afterAbort.error, fetchCalls], [false, '服务正在停止', beforeAbort]);
  } finally {}
}));

test('多账户隔离与汇总：entropy 与 entropy_scalp 各自采集、按账户筛选，误配同地址时汇总不去重不双算', () => withStore('tp-entropy-multi-', async store => {
    let map: Partial<Record<'entropy' | 'entropy_scalp', string>> = { entropy: ADDR_A, entropy_scalp: ADDR_B };
    const collector = createEntropyCostCollector({
      store,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { type: string; user?: string };
        if (body.type === 'userFees') {
          return Response.json({ userCrossRate: body.user === ADDR_B ? '0.00035' : '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
        }
        if (body.type === 'allMids') return Response.json({ HYPE: '66.0' });
        if (body.type === 'userFillsByTime') {
          return Response.json([body.user === ADDR_B ? fillRow(902, { time: T0 - 5_000, fee: '0.006' }) : fillRow(901, { time: T0 - 10_000, fee: '0.009' })]);
        }
        return Response.json({});
      }) as typeof fetch,
      now: () => T0,
      signalFor: () => AbortSignal.timeout(1000),
      entropyAccounts: () => map,
      assumedFeeBps: () => 0.2,
      markets: () => [MARKET_SNDK],
    });
    const synced = await collector.sync(true);
    assert.deepEqual([synced.ok, synced.configured, synced.added], [true, true, 2]);

    const allView = collector.view(0, T0, 50, 'all');
    assert.deepEqual(allView.accounts, { entropy: true, entropy_scalp: true });
    assert.equal(allView.summary.fills, 2);
    assert.equal(allView.fills.map(f => [f.tid, f.account]).join(','), '902,entropy_scalp,901,entropy');
    assert.equal(allView.byAccount?.entropy?.summary.fills, 1);
    assert.equal(allView.byAccount?.entropy_scalp?.summary.fills, 1);

    const scalpView = collector.view(0, T0, 50, 'entropy_scalp');
    assert.equal(scalpView.account, 'entropy_scalp');
    assert.equal(scalpView.summary.fills, 1);
    assert.equal(scalpView.fills[0]!.tid, 902);
    assert.equal(scalpView.fills[0]!.account, 'entropy_scalp');

    const mainView = collector.view(0, T0, 50, 'entropy');
    assert.equal(mainView.summary.fills, 1);
    assert.equal(mainView.fills[0]!.tid, 901);

    assert.throws(() => collector.view(0, T0, 50, 'bad'), /账户筛选须为 all、entropy 或 entropy_scalp/);

    // Same address mapped to both keys -> 'all' must dedup by hash (count fills once).
    map = { entropy: ADDR_A, entropy_scalp: ADDR_A };
    const dedupView = collector.view(0, T0, 50, 'all');
    assert.equal(dedupView.summary.fills, 1);
}));

test('entropyFirstFillTimes：同一自编号取最早一条成交，限行数时留下最新的自编号，排除没有自编号的行与别的账户', () => withStore('tp-entropy-first-fill-', store => {
    const hashA = accountHashOf(ADDR_A);
    const hashB = accountHashOf(ADDR_B);
    const row = (accountHash: string, tid: number, cloid: string | null, time: number) => ({
      accountHash, tid, oid: tid, cloid, time, coin: 'io:NVDA', side: 'B', dir: 'Open Long', crossed: true, px: 180, sz: 1, notionalUsd: 180,
      feeUsd: 0.015, feeToken: 'USDC', builderFeeUsd: 0, closedPnl: null, livePositionId: null, livePurpose: null, assumedFeeBps: null, catalogFeeBps: null,
      deployerFeeScale: null, growthMode: null, hlCrossRate: null, hlReferralDiscount: null, hlStakingDiscount: null, hypePriceUsd: null, recordedAt: T0,
    });
    store.upsertEntropyFills([
      row(hashA, 1, '0xaa', T0 - 900), row(hashA, 2, '0xaa', T0 - 950), row(hashA, 3, '0xaa', T0 - 100), // 一笔订单分三条成交，最新一条比别的订单都新
      row(hashA, 4, '0xbb', T0 - 500),
      row(hashA, 5, '0xcc', T0 - 300),
      row(hashA, 6, '0xdd', T0 - 5_000),
      row(hashA, 7, null, T0 - 200),
      row(hashB, 8, '0xee', T0 - 250),
    ] as Parameters<typeof store.upsertEntropyFills>[0]);
    const rows = (accountHash: string, from: number, limit: number) => store.entropyFirstFillTimes(accountHash, from, limit).map(item => ({ ...item }));
    assert.deepEqual(rows(hashA, 0, 100), [
      { cloid: '0xcc', time: T0 - 300 }, { cloid: '0xbb', time: T0 - 500 }, { cloid: '0xaa', time: T0 - 950 }, { cloid: '0xdd', time: T0 - 5_000 },
    ], '按每个自编号最早的成交时刻倒序，不是按最新一条');
    assert.deepEqual(store.entropyFirstFillTimes(hashA, 0, 2).map(item => item.cloid), ['0xcc', '0xbb'], '限行数时丢的是最旧的自编号');
    assert.deepEqual(store.entropyFirstFillTimes(hashA, T0 - 1_000, 100).map(item => item.cloid), ['0xcc', '0xbb', '0xaa'], '起点之前的成交不取');
    assert.deepEqual(rows(hashB, 0, 100), [{ cloid: '0xee', time: T0 - 250 }]);
    assert.deepEqual(store.entropyFirstFillTimes(accountHashOf(`0x${'9'.repeat(40)}`), 0, 100), []);
}));

test('Entropy T3 自返 80% + 推荐人 T4 全返 50%（合计 130%）：快照/目录/非 Growth 拆算、上限钳位与负 Maker 返佣不倒算', async () => {
  const snap0 = { userCrossRate: 0.00045, referralDiscount: 0.04, stakingDiscount: 0 };
  const growthSnap = entropyTier3Fee(0.9, snap0)!;
  assert.equal(growthSnap.source, 'snapshot');
  assert.equal(growthSnap.rebateRate, ENTROPY_T3_REBATE_RATE);
  assert.ok(Math.abs(ENTROPY_T3_SELF_REBATE_RATE - 0.8) < 1e-12);
  assert.ok(Math.abs(ENTROPY_REFERRER_REBATE_RATE - 0.5) < 1e-12);
  assert.ok(Math.abs(ENTROPY_T3_REBATE_RATE - 1.3) < 1e-12);
  assert.ok(Math.abs(growthSnap.grossFeeBps - 0.864) < 1e-12);
  assert.ok(Math.abs(growthSnap.rebateBps - 1.1232) < 1e-12);
  assert.ok(Math.abs(growthSnap.netFeeBps - (-0.2592)) < 1e-12);

  const growthCatalog = entropyTier3Fee(0.9, null)!;
  assert.equal(growthCatalog.source, 'catalog');
  assert.ok(Math.abs(growthCatalog.grossFeeBps - 0.9) < 1e-12);
  assert.ok(Math.abs(growthCatalog.rebateBps - 1.17) < 1e-12);
  assert.ok(Math.abs(growthCatalog.netFeeBps - (-0.27)) < 1e-12);

  const nonGrowth = entropyTier3Fee(9.0, snap0)!;
  assert.ok(Math.abs(nonGrowth.grossFeeBps - 8.64) < 1e-12);
  assert.ok(Math.abs(nonGrowth.rebateBps - 11.232) < 1e-12);
  assert.ok(Math.abs(nonGrowth.netFeeBps - (-2.592)) < 1e-12);

  // 返佣比例越界防御：低于 0 归 0，高于 ENTROPY_MAX_REBATE_RATE 钳位至上限
  assert.equal(entropyTier3Fee(0.9, snap0, -0.5)!.rebateRate, 0);
  assert.equal(entropyTier3Fee(0.9, snap0, 5)!.rebateRate, ENTROPY_MAX_REBATE_RATE);
  assert.ok(Math.abs(entropyTier3Fee(0.9, snap0, 5)!.netFeeBps - (-0.864)) < 1e-12);

  // 市场目录费率未知时 fail-closed 返回 null，不猜成 Growth Mode
  assert.equal(entropyTier3Fee(null, snap0), null);
  // 非有限折扣（如 NaN）防御性按 0 处理，绝不污染 feeBps 为 NaN
  const nanDisc = entropyTier3Fee(0.9, { userCrossRate: 0.00045, referralDiscount: Number.NaN, stakingDiscount: Number.NaN })!;
  assert.ok(Math.abs(nanDisc.grossFeeBps - 0.9) < 1e-12);
  assert.ok(Math.abs(nanDisc.netFeeBps - (-0.27)) < 1e-12);

  // 成本汇总：负 Maker 返佣与非 USDC 计费不倒算返佣，并输出自返/推荐拆项
  await withStore('tp-entropy-t3-', async store => {
    const collector = createEntropyCostCollector({
      store,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { type: string };
        if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0.00015', activeReferralDiscount: '0.04', activeStakingDiscount: { discount: '0' } });
        if (body.type === 'allMids') return Response.json({ HYPE: '66.0' });
        if (body.type === 'userFillsByTime') {
          return Response.json([
            fillRow(1001, { px: '100', sz: '1', fee: '0.00864', crossed: true, feeToken: 'USDC' }),
            fillRow(1002, { px: '100', sz: '1', fee: '-0.002', crossed: false, feeToken: 'USDC' }),
            fillRow(1003, { px: '100', sz: '1', fee: '0.0001', crossed: true, feeToken: 'HYPE' }),
          ]);
        }
        return Response.json({});
      }) as typeof fetch,
      now: () => T0,
      signalFor: () => AbortSignal.timeout(1000),
      entropyAccounts: () => ({ entropy: ADDR_A }),
      assumedFeeBps: () => -0.2592,
      markets: () => [MARKET_SNDK],
    });
    await collector.sync(true);
    const v = collector.view(0, T0, 50, 'entropy');
    assert.ok(Math.abs((v.tier3RebateRate ?? 0) - 1.3) < 1e-12);
    assert.ok(Math.abs((v.selfRebateRate ?? 0) - 0.8) < 1e-12);
    assert.ok(Math.abs((v.referrerRebateRate ?? 0) - 0.5) < 1e-12);
    assert.ok(Math.abs((v.tier3NetFeeBps ?? 0) - (-0.2592)) < 1e-12);
    assert.ok(Math.abs((v.tier3RoundTripBps ?? 0) - (-0.5184)) < 1e-12);
    assert.ok(Math.abs((v.byAccount?.entropy?.tier3NetFeeBps ?? 0) - (-0.2592)) < 1e-12);
    assert.ok(Math.abs((v.summary.expectedSelfRebateUsd ?? 0) - 0.00864 * 0.8) < 1e-12);
    assert.ok(Math.abs((v.summary.expectedReferrerRebateUsd ?? 0) - 0.00864 * 0.5) < 1e-12);
    assert.ok(Math.abs((v.summary.expectedTier3RebateUsd ?? 0) - 0.00864 * 1.3) < 1e-12);
    const expectedNet = (0.00864 - 0.002) - 0.00864 * 1.3;
    assert.ok(expectedNet < 0, '130% 返佣下净手续费为负（净返佣收入）');
    assert.ok(Math.abs((v.summary.expectedTier3NetFeeUsd ?? 0) - expectedNet) < 1e-12);
    assert.ok(Math.abs((v.summary.expectedTier3NetFeeBps ?? 0) - (expectedNet / 200) * 10_000) < 1e-10);
  });
});

test('entropy-cost view() 缓存：按 (hash, from, to, fillVersion) 复用、滑窗推移复用、回填 HYPE 价即时失效与 assumedFeeBps 分离', t => withStore('tp-entropy-cost-cache-', async (store, dir) => {
    let clock = T0;
    let assumed: number | null = null;
    let sendMissingHype = true;
    const collector = createEntropyCostCollector({
      store,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number };
        if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
        if (body.type === 'allMids') return Response.json(sendMissingHype ? {} : { HYPE: '70.0' });
        if (body.type === 'userFillsByTime') {
          if (body.startTime && body.startTime > T0 - 30_000) return Response.json([]);
          return Response.json([fillRow(9001, { time: T0 - 60_000, px: '100', sz: '2', fee: '0.018' })]);
        }
        return Response.json({});
      }) as typeof fetch,
      now: () => clock,
      signalFor: () => AbortSignal.timeout(1000),
      entropyAccounts: () => ({ entropy: ADDR_A }),
      assumedFeeBps: () => assumed,
      markets: () => [MARKET_SNDK],
    });

    await collector.sync(true);
    assumed = 0.9;
    const fillsSpy = t.mock.method(store, 'entropyFillsAll');

    // 首次读取：查库 1 次
    const v1 = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 1);
    assert.equal(v1.fills.length, 1);
    assert.equal(v1.fills[0]!.hypePriceUsd, null);
    assert.ok(Math.abs(v1.summary.assumedFeeUsd - 200 * 0.9 / 10_000) < 1e-12);

    // 同参数重复查询：命中缓存（0 次额外查库）
    const v2 = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 1);
    assert.equal(v2.summary.fills, 1);

    // 常规 30s 轮询，默认 14d 滑窗右移（没有成交跨过左右边界）：继续命中缓存
    clock += 30_000;
    const v3 = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 1, '默认 14d 滑窗推进且无边界越界时复用缓存');
    assert.equal(v3.summary.fills, 1);

    // 更改 assumedFeeBps：不重新查库，但即时重算 assumedFeeUsd 与 rebateGapUsd
    assumed = 1.8;
    const vFee = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 1);
    assert.ok(Math.abs(vFee.summary.assumedFeeUsd - 200 * 1.8 / 10_000) < 1e-12);

    // 回填 HYPE 历史价（added=0 但 hypeBackfilled>0）：必须递增 entropyFillVersion 使缓存失效
    sendMissingHype = false;
    clock += 10_000;
    await collector.sync(true);
    const vBackfilled = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 2, 'added=0 但回填 HYPE 价格后须失效缓存重读');
    assert.equal(vBackfilled.fills[0]!.hypePriceUsd, 70.0);

    // 直接新增成交：entropyFillVersion 递增后缓存立即失效
    store.upsertEntropyFills([{
      accountHash: accountHashOf(ADDR_A),
      tid: 9002,
      oid: 10002,
      cloid: null,
      time: clock - 1_000,
      coin: 'io:SNDK',
      side: 'A',
      dir: 'Close Long',
      crossed: true,
      px: 101,
      sz: 2,
      notionalUsd: 202,
      feeUsd: 0.01818,
      feeToken: 'USDC',
      builderFeeUsd: 0,
      closedPnl: 2,
      livePositionId: null,
      livePurpose: null,
      assumedFeeBps: 1.8,
      catalogFeeBps: 0.9,
      deployerFeeScale: 1,
      growthMode: 'enabled',
      hlCrossRate: 0.00045,
      hlReferralDiscount: 0,
      hlStakingDiscount: 0,
      hypePriceUsd: 70.0,
      recordedAt: clock,
    }]);
    const vAdded = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 3);
    assert.equal(vAdded.summary.fills, 2);

    // from > oldestTime 时不重查库，走内存精确切片过滤
    const vSlice = collector.view(T0 - 50_000, clock, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 3, '缩窄左界 from > oldestTime 应内存切片而非重查 SQLite');
    assert.equal(vSlice.summary.fills, 1);
    assert.equal(vSlice.fills[0]!.tid, 9002);

    // nextTimeAfterTo 边界：用更早左界 (0, T0 - 30_000) 创建独立缓存项（此时 9002 在 clock - 1_000 > to）；右移至未越界复用，越过 9002 触发重查库
    const vLeftWin = collector.view(0, T0 - 30_000, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 4);
    assert.equal(vLeftWin.summary.fills, 1);
    const vBeforeNext = collector.view(0, clock - 5_000, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 4, 'to < nextTimeAfterTo 时命中扩展缓存');
    assert.equal(vBeforeNext.summary.fills, 1);
    const vCrossNext = collector.view(0, clock - 500, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 5, 'to >= nextTimeAfterTo 时须重新查询 SQLite');
    assert.equal(vCrossNext.summary.fills, 2);

    // 跨连接（模拟另一进程）直接写入新成交：PRAGMA data_version 递增触发缓存即时失效
    const extStore = openVarLighterStore(path.join(dir, 'varlighter.sqlite'));
    try {
      extStore.upsertEntropyFills([{
        accountHash: accountHashOf(ADDR_A),
        tid: 9003,
        oid: 10003,
        cloid: null,
        time: clock + 5_000,
        coin: 'io:SNDK',
        side: 'B',
        dir: 'Open Long',
        crossed: true,
        px: 102,
        sz: 1,
        notionalUsd: 102,
        feeUsd: 0.00918,
        feeToken: 'USDC',
        builderFeeUsd: 0,
        closedPnl: 0,
        livePositionId: null,
        livePurpose: null,
        assumedFeeBps: 1.8,
        catalogFeeBps: 0.9,
        deployerFeeScale: 1,
        growthMode: 'enabled',
        hlCrossRate: 0.00045,
        hlReferralDiscount: 0,
        hlStakingDiscount: 0,
        hypePriceUsd: 70.0,
        recordedAt: clock + 5_000,
      }]);
    } finally {
      extStore.close();
    }
    clock += 6_000;
    const vExt = collector.view(undefined, undefined, 50, 'entropy');
    assert.equal(fillsSpy.mock.callCount(), 6, '跨连接写入后 PRAGMA data_version 变化须立即失效缓存');
    assert.equal(vExt.summary.fills, 3);
}));

test('Entropy Maker 挂单费率与负实扣/zero-fee T3 返佣边界', () => {
  // 1. Growth Mode 目录taker=0.9 bps 时，无 snapshot 回退按 1.5/4.5 折算到 0.3 bps，T3 返佣 130% -> 净 -0.09 bps
  const catalogMaker = entropyTier3MakerFee(0.9, null)!;
  assert.equal(catalogMaker.source, 'catalog');
  assert.ok(Math.abs(catalogMaker.grossFeeBps - 0.3) < 1e-9);
  assert.ok(Math.abs(catalogMaker.netFeeBps - (-0.09)) < 1e-9);

  // 2. HL userAddRate=0（Maker 免手续费）时不得把负挂单/零实扣乘以返佣率倒算虚高返佣
  const snapZero = entropyMakerExchangeFeeBps(0.9, { userAddRate: 0, referralDiscount: 0, stakingDiscount: 0 });
  assert.ok(snapZero);
  assert.equal(snapZero.feeBps, 0);
  const zeroMaker = entropyTier3MakerFee(0.9, { userAddRate: 0, referralDiscount: 0, stakingDiscount: 0 })!;
  assert.equal(zeroMaker.rebateBps, 0);
  assert.equal(zeroMaker.netFeeBps, 0);

  // 3. HL userAddRate < 0（官方挂单返佣）时不叠乘 T3 返佣比例，保留负毛费率为净费率
  const negSnap = { userAddRate: -0.00003, referralDiscount: 0, stakingDiscount: 0 };
  const negMaker = entropyTier3MakerFee(0.9, negSnap)!;
  assert.ok(negMaker.grossFeeBps < 0);
  assert.equal(negMaker.rebateBps, 0);
  assert.equal(negMaker.netFeeBps, negMaker.grossFeeBps);
});

test('R3 P1-37 & P2-24：满页拆分后段失败保留 safeCoveredUntil 连续覆盖、HYPE 历史价缺失定时回填、非 USDC 不混入 rebateGapUsd 及重叠窗边界', () => withStore('tp-entropy-cost-p137-', async store => {
  // 1) P1-37：首次满页（2000 条）拆出 [A, B] 与 [B+1, C]，前段成功、后段失败 -> cursorMs 保留 B 且 coveredFromMs 保留 A；次轮补齐后 rebateBasis 达 complete（不降级 unknown_start）
  let clock = T0;
  const winStart = T0 - 2 * 3_600_000;
  // syncAccount 从 Math.max(0, cursorMs - 60_000) 拉起（CURSOR_OVERLAP_MS=60s）
  const actualStart = winStart - 60_000;
  const splitMid = Math.floor((actualStart + T0) / 2);
  let failRightHalf = true;
  let failCandles = true;
  const fullPageRows = Array.from({ length: 2_000 }, (_, i) => fillRow(50_000 + i, {
    coin: i < 10 ? 'io:SNDK' : 'BTC',
    time: winStart + Math.floor((i * (T0 - winStart)) / 2_000),
    px: '100',
    sz: '1',
    fee: i === 0 ? '0.01' : '0.009',
    feeToken: i === 0 ? 'HYPE' : 'USDC',
  }));
  const leftRows = fullPageRows.filter(r => r.coin === 'io:SNDK' && r.time <= splitMid);
  const rightRows = [fillRow(60_001, { coin: 'io:SNDK', time: splitMid + 5_000, px: '100', sz: '1', fee: '0.009', feeToken: 'USDC' })];

  const collector = createEntropyCostCollector({
    store,
    fetchImpl: (async (_u: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { type: string; startTime?: number; endTime?: number; req?: { startTime?: number; endTime?: number } };
      if (body.type === 'userFees') return Response.json({ userCrossRate: '0.00045', userAddRate: '0', activeReferralDiscount: '0', activeStakingDiscount: { discount: '0' } });
      if (body.type === 'allMids') return Response.json(failCandles ? {} : { HYPE: '40.0' });
      if (body.type === 'candleSnapshot') {
        if (failCandles) return new Response('503', { status: 503 });
        const hourStart = Math.floor(winStart / 3_600_000) * 3_600_000;
        return Response.json([
          { t: hourStart, c: '38.5' },
          { t: hourStart + 3_600_000, c: '39.0' },
          { t: hourStart + 2 * 3_600_000, c: '40.0' },
        ]);
      }
      if (body.type === 'userFillsByTime') {
        const st = body.startTime ?? 0;
        const et = body.endTime ?? clock;
        // 首次大跨度窗口返回 2000 条触发二分拆分
        if (st <= actualStart && et >= T0) return Response.json(fullPageRows);
        // 左半段成功
        if (et <= splitMid) return Response.json(leftRows);
        // 右半段首轮失败，次轮成功
        if (st === splitMid + 1 && et >= T0) {
          if (failRightHalf) return new Response('upstream error', { status: 502 });
          return Response.json(rightRows);
        }
        return Response.json([]);
      }
      return Response.json({});
    }) as typeof fetch,
    now: () => clock,
    signalFor: () => AbortSignal.timeout(2_000),
    entropyAccounts: () => ({ entropy: ADDR_A }),
    assumedFeeBps: () => 0.2,
    markets: () => [MARKET_SNDK],
  });

  // 预置起点同步状态，使首轮以 [winStart, T0] 拉取并命中 2000 条拆分
  const hashA = accountHashOf(ADDR_A);
  store.setState(ENTROPY_COST_SYNC_KEY, {
    [hashA]: {
      cursorMs: winStart,
      coveredFromMs: winStart,
      pendingQueue: [],
      lastSyncAt: null,
      lastOkAt: null,
      lastError: null,
    },
  }, clock);

  // 第 1 轮：左半段成功、右半段 502 失败，同时 candleSnapshot 503 导致 hypePriceUsd=null
  await collector.sync(true);
  const allSync = store.state<Record<string, { cursorMs: number; coveredFromMs: number | null; pendingQueue: [number, number][] }>>(ENTROPY_COST_SYNC_KEY)!;
  const stateAfterPartial = allSync[hashA]!;
  assert.ok(stateAfterPartial.cursorMs >= splitMid, `P1-37：前段成功出队后 cursorMs(${stateAfterPartial.cursorMs}) 必须推进到 splitMid(${splitMid}) 保持覆盖连续`);
  assert.equal(stateAfterPartial.coveredFromMs, winStart, 'P1-37：coveredFromMs 不得因后段失败丢失');
  assert.equal(stateAfterPartial.pendingQueue.length >= 1, true);
  assert.ok(stateAfterPartial.pendingQueue[0]![0] <= stateAfterPartial.cursorMs + 1, '待补队列左界须与 cursorMs 连续衔接');

  // 2) P2-24：校验非 USDC 手续费（tid=50000 feeToken=HYPE）不混入 rebateGapUsd
  const viewMid = collector.view(winStart, T0, 50, 'entropy');
  const usdcFills = viewMid.fills.filter(f => f.feeToken.toUpperCase() === 'USDC');
  const expectedUsdcFee = usdcFills.reduce((s, f) => s + f.feeUsd, 0);
  const expectedUsdcAssumed = usdcFills.reduce((s, f) => s + (f.notionalUsd * 0.2) / 10_000, 0);
  assert.equal(viewMid.summary.nonUsdcFeeCount, 1);
  assert.ok(Math.abs((viewMid.summary.rebateGapUsd ?? 999) - (expectedUsdcFee - expectedUsdcAssumed)) < 1e-9, 'P2-24：rebateGapUsd 必须仅按 USDC 成交净差计算，不混减 HYPE/非 USDC 成交');
  assert.ok(Math.abs((viewMid.summary.rebateGapUsd ?? 0) - (viewMid.summary.usdcFeeUsd - viewMid.summary.assumedFeeUsd)) > 1e-6, 'P2-24：rebateGapUsd 不得等于 usdcFeeUsd - 含非USDC总assumedFeeUsd');

  // 第 2 轮：右半段恢复 + HYPE K 线恢复；推进时钟 65s 越过 CURSOR_OVERLAP_MS(60s)
  failRightHalf = false;
  failCandles = false;
  clock = T0 + 10_000;
  await collector.sync(true);

  // P2-24：此时 cursorMs = T0 + 10s，未越过 (T0 + 1) - 1 + 60s 重叠窗 -> rebateBasis 仍应为 syncing 而非 complete
  const basisBeforeOverlap = collector.rebateBasis(hashA, winStart, T0 + 1);
  assert.equal(basisBeforeOverlap.coverage.state, 'syncing', 'P2-24：cursorMs 未跨过 60s CURSOR_OVERLAP_MS 前不得过早宣称 complete');

  // 推进时钟过重叠窗后再同步 -> rebateBasis 达到 complete，且历史缺失的 hype_price_usd 已全部回填！
  clock = T0 + 70_000;
  await collector.sync(true);
  const basisComplete = collector.rebateBasis(hashA, winStart, T0 + 1);
  assert.equal(basisComplete.coverage.state, 'complete', 'P1-37 & P2-24：补齐后段并跨过重叠窗后覆盖完整达到 complete');
  const missingAfterBackfill = store.entropyFillsMissingHype(hashA, winStart, 100);
  assert.equal(missingAfterBackfill.length, 0, 'P1-37：后续同步应自动有界回填历史缺失的 hype_price_usd');
}));
