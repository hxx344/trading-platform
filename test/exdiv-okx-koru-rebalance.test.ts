// 美股收盘前 EWY 单腿调仓专项测试（全离线，零实盘请求）：
// - 12/24 13:00 ET 半日市与常规 16:00 ET 收盘窗口、2026-12-29 09:00 UTC+8 切价门控；
// - 双腿新鲜指数价 3 * Q_KORU * P_idx,KORU - Q_EWY * P_idx,EWY 触发加多/减多与 hold；
// - 非对称 L084 护栏（减多豁免，加多受上限/倍数/可用保证金/贴水/资金费阻断）；
// - 手动预览确认、自动调仓每日 nyDate 仅 1 次、台账失配转 attention、中途 uncertain 停发并锁日。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { cmp } from '../src/decimal.ts';
import { createOkxKoruEngine } from '../src/exdiv-arb/okx-koru/engine.ts';
import { openOkxKoruStore } from '../src/exdiv-arb/okx-koru/store.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_ULY,
  OKX_KORU_INST_ID,
  OKX_KORU_ULY,
  type OkxKoruEngine,
  type OkxKoruEngineOptions,
} from '../src/exdiv-arb/okx-koru/types.ts';
import { FAKE_OKX_CREDENTIALS, FakeOkxKoru } from './helpers/fake-okx-koru.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const signal = () => new AbortController().signal;

async function setupWithOpenPosition(
  t: test.TestContext,
  nowMs: number,
  engineOverrides: Partial<OkxKoruEngineOptions> = {},
): Promise<{ fake: FakeOkxKoru; engine: OkxKoruEngine; alerts: string[] }> {
  const dir = makeTempDir('tp-okx-koru-reb-');
  const fake = new FakeOkxKoru(nowMs);
  // 方便手算的基础价：EWY = 100.00，KORU = 50.000
  // 开仓 totalNotional = 16_000 -> EWY 75% = 12_000 (120 股 @ 100)，KORU 25% = 4_000 (80 股 @ 50)
  // 校验：3 * 80 * 50 = 12_000 == 120 * 100
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '1000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };
  fake.funding[OKX_EWY_INST_ID] = { fundingRate: '0.00005', nextFundingRate: '0.00005', intervalHours: 8, nextFundingOffsetMs: 3_600_000 };
  fake.funding[OKX_KORU_INST_ID] = { fundingRate: '0.00005', nextFundingRate: '0.00005', intervalHours: 8, nextFundingOffsetMs: 3_600_000 };

  const alerts: string[] = [];
  const engine = createOkxKoruEngine({
    dataDir: dir,
    fetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    notify: (_cat, text) => { alerts.push(text); },
    notifyOnce: (_key, _cat, text) => { alerts.push(text); return true; },
    sleep: async (ms, sig) => {
      if (sig?.aborted) throw new Error('aborted');
      fake.clock += ms;
    },
    ...engineOverrides,
  });
  t.after(() => { engine.close(); removeTempDir(dir); });

  await engine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await engine.refreshMarket(signal());
  const openPrev = await engine.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 12_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 8,
    sliceIntervalSec: 1,
  }, signal());
  const opened = await engine.executeOpen({ previewId: openPrev.previewId }, 'req-open-base', 'sess-1', signal());
  assert.equal(opened.position.status, 'open');
  assert.equal(cmp(opened.position.ewyQty, '120'), 0);
  assert.equal(cmp(opened.position.koruQty, '80'), 0);
  return { fake, engine, alerts };
}

test('12/24 13:00 ET 半日市、常规 16:00 ET 收盘窗口与 2026-12-29 09:00 UTC+8 切价门控准确识别', async t => {
  // 1. 2026-12-24 12:40 ET (17:40 UTC)：圣诞平安夜提前 13:00 ET 收盘，距收盘 20 分钟 -> 窗口内且 isEarlyClose=true
  const eve1240Et = Date.UTC(2026, 11, 24, 17, 40, 0);
  const { fake, engine } = await setupWithOpenPosition(t, eve1240Et);

  const eveView = await engine.refreshMarket(signal());
  assert.equal(eveView.market.metrics.nyClose.nyDate, '2026-12-24');
  assert.equal(eveView.market.metrics.nyClose.isTradingDay, true);
  assert.equal(eveView.market.metrics.nyClose.isEarlyClose, true);
  assert.equal(eveView.market.metrics.nyClose.inRebalanceWindow, true);
  assert.equal(eveView.market.metrics.pastCutoff, false);

  // 2. 2026-12-23 15:40 ET (20:40 UTC)：常规 16:00 ET 收盘，距收盘 20 分钟 -> 窗口内且 isEarlyClose=false
  fake.clock = Date.UTC(2026, 11, 23, 20, 40, 0);
  const regView = await engine.refreshMarket(signal());
  assert.equal(regView.market.metrics.nyClose.nyDate, '2026-12-23');
  assert.equal(regView.market.metrics.nyClose.isEarlyClose, false);
  assert.equal(regView.market.metrics.nyClose.inRebalanceWindow, true);

  // 3. 2026-12-25 17:40 UTC：圣诞休市 -> isTradingDay=false, inRebalanceWindow=false
  fake.clock = Date.UTC(2026, 11, 25, 17, 40, 0);
  const holidayView = await engine.refreshMarket(signal());
  assert.equal(holidayView.market.metrics.nyClose.isTradingDay, false);
  assert.equal(holidayView.market.metrics.nyClose.inRebalanceWindow, false);

  // 4. 2026-12-29 09:05 UTC+8 (01:05 UTC)：已过除息切价门控 -> pastCutoff=true，加多调仓被切价门控拒绝
  fake.clock = Date.UTC(2026, 11, 29, 1, 5, 0);
  fake.indexes[OKX_KORU_ULY] = { idxPx: '60.000', tsOffsetMs: -100 }; // 3 * 80 * 60 = 14400 > 12000 (+2400)
  const postCutoff = await engine.refreshMarket(signal());
  assert.equal(postCutoff.market.metrics.pastCutoff, true);
  assert.equal(postCutoff.market.metrics.rebalanceAdvice.action, 'past_cutoff');
  await assert.rejects(
    () => engine.previewRebalance({}, signal()),
    (err: unknown) => err instanceof ContractError && (err.status === 409 || err.status === 400),
  );
});

test('双腿新鲜指数价触发加多/减多/hold 与手动预演确认执行', async t => {
  const { fake, engine } = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0));

  // 1. 初始均衡：3 * 80 * 50 - 120 * 100 = 0 -> hold
  const holdView = await engine.refreshMarket(signal());
  assert.equal(holdView.market.metrics.rebalanceAdvice.action, 'hold');

  // 2. KORU 指数涨至 55，EWY 指数 100 -> 目标 EWY = 3 * 80 * 55 = 13200，当前 12000，delta = +1200 (+12 股) -> add_long_ewy
  fake.indexes[OKX_KORU_ULY] = { idxPx: '55.000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '54.900', ask: '54.920', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  const addView = await engine.refreshMarket(signal());
  assert.equal(addView.market.metrics.rebalanceAdvice.action, 'add_long_ewy');
  assert.ok((addView.market.metrics.rebalanceAdvice.deltaEwyUsd ?? 0) > 1100);

  const addPrev = await engine.previewRebalance({}, signal());
  assert.equal(addPrev.direction, 'add_long_ewy');
  assert.equal(cmp(addPrev.deltaEwyQty, '12'), 0);

  const addRes = await engine.executeRebalance({ previewId: addPrev.previewId }, 'req-reb-add-1', 'sess-1', signal());
  assert.equal(addRes.position.status, 'open');
  assert.equal(cmp(addRes.position.ewyQty, '132'), 0, '单腿加多应将 EWY 股数从 120 增至 132');
  assert.equal(cmp(addRes.position.koruQty, '80'), 0, '单腿调仓不得改动 KORU 空仓');

  // 3. KORU 指数跌回 45，EWY 指数 100 -> 目标 EWY = 3 * 80 * 45 = 10800，当前 13200，delta = -2400 (-24 股) -> reduce_long_ewy
  fake.indexes[OKX_KORU_ULY] = { idxPx: '45.000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '44.950', ask: '44.970', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  const redView = await engine.refreshMarket(signal());
  assert.equal(redView.market.metrics.rebalanceAdvice.action, 'reduce_long_ewy');

  const redPrev = await engine.previewRebalance({}, signal());
  assert.equal(redPrev.direction, 'reduce_long_ewy');
  assert.equal(cmp(redPrev.deltaEwyQty, '24'), 0);

  const redRes = await engine.executeRebalance({ previewId: redPrev.previewId }, 'req-reb-red-1', 'sess-1', signal());
  assert.equal(redRes.position.status, 'open');
  assert.equal(cmp(redRes.position.ewyQty, '108'), 0, '单腿减多应将 EWY 股数从 132 减至 108');
  assert.equal(cmp(redRes.position.koruQty, '80'), 0);

  // 4. 指数价缺失 -> index_unavailable，禁止预演（fail-closed）
  fake.indexFaults[OKX_EWY_ULY] = 'missing';
  const noIdx = await engine.refreshMarket(signal());
  assert.equal(noIdx.market.metrics.rebalanceAdvice.action, 'index_unavailable');
  await assert.rejects(() => engine.previewRebalance({}, signal()), (err: unknown) => err instanceof ContractError);
});

test('非对称 L084 护栏：减多豁免上限/保证金/资金费，加多受上限、可用保证金与日化资金费严格拦截', async t => {
  const { fake, engine } = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0));

  // 开启自动调仓，收紧加多护栏：maxEwyNotionalUsd=12000（已触顶）、minAvailableMarginUsd=50000、dailyFundingBp=10
  const baseCfg = engine.stateView().config;
  engine.saveConfig({
    expectedRevision: baseCfg.revision,
    config: {
      autoRebalanceEnabled: true,
      rebalanceMaxEwyNotionalUsd: 12_000,
      rebalanceMaxEwyMultiplierOfBase: 1.0,
      rebalanceMinAvailableMarginUsd: 50_000,
      rebalancePauseAddAboveDailyFundingBp: 10,
    },
  }, 'req-reb-cfg-guard', 'sess-1');

  // 场景 A：加多触顶 -> 被 blocked_cap 拦截，零发单
  fake.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  const ordersBefore = fake.count('POST /api/v5/trade/order');
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBefore, '加多触顶必须零发单');
  assert.equal(engine.stateView().rebalanceState.lastOutcome, 'blocked_cap');

  // 场景 B：放宽上限，拉低可用保证金 -> 被 blocked_margin 拦截
  const cfg2 = engine.stateView().config;
  engine.saveConfig({
    expectedRevision: cfg2.revision,
    config: {
      rebalanceMaxEwyNotionalUsd: 250_000,
      rebalanceMaxEwyMultiplierOfBase: 2.0,
    },
  }, 'req-reb-cfg-margin', 'sess-1');
  fake.availUsdt = '2000'; // < 50_000
  fake.clock += 2_000;
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBefore, '可用保证金不足时加多必须拦截');
  assert.equal(engine.stateView().rebalanceState.lastOutcome, 'blocked_margin');

  // 场景 C：恢复保证金，抬高日化净资金费（> 10bp）-> 被 blocked_funding 拦截
  fake.availUsdt = '150000';
  fake.funding[OKX_EWY_INST_ID] = { fundingRate: '0.0005', nextFundingRate: '0.0005', intervalHours: 8, nextFundingOffsetMs: 3_600_000 }; // 3 * 5bp * 3 = 45bp/day
  fake.clock += 2_000;
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBefore, '日化资金费超限时加多必须拦截');
  assert.equal(engine.stateView().rebalanceState.lastOutcome, 'blocked_funding');

  // 场景 D（L084 非对称减多豁免）：在保证金不足 + 资金费超限 + 上限收紧全部同时生效下，行情下跌触发减多仍须无阻放行！
  fake.availUsdt = '500';
  fake.indexes[OKX_KORU_ULY] = { idxPx: '42.000', tsOffsetMs: -100 }; // 3 * 80 * 42 = 10080 < 12000 (delta = -1920)
  fake.books[OKX_KORU_INST_ID] = { bid: '41.950', ask: '41.970', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.clock += 2_000;
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  const afterReduce = engine.stateView();
  assert.equal(afterReduce.rebalanceState.lastOutcome, 'completed');
  assert.equal(afterReduce.rebalanceState.lastAutoNyDate, '2026-12-23');
  assert.ok(cmp(afterReduce.position.ewyQty, '120') < 0, 'L084 减多豁免须成功减仓');

  // 场景 E：同一 nyDate 再次 evaluateAutoRebalance 严格幂等（每天最多 1 次）
  const ordersAfterOnce = fake.count('POST /api/v5/trade/order');
  fake.indexes[OKX_KORU_ULY] = { idxPx: '35.000', tsOffsetMs: -100 };
  fake.clock += 5_000;
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), ordersAfterOnce, '同一 nyDate 不得重复自动调仓');
});

test('调仓前实仓台账失配转 attention 零发单；调仓中途 uncertain 停发续批并锁当日 nyDate', async t => {
  // 1. 远端 EWY 实仓与本地台账差异超过 tolerance -> 标 attention 且零发单
  const case1 = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0));
  const cfg1 = case1.engine.stateView().config;
  case1.engine.saveConfig({
    expectedRevision: cfg1.revision,
    config: { autoRebalanceEnabled: true, rebalanceMismatchTolerancePct: 2 },
  }, 'req-mis-cfg', 'sess-1');
  case1.fake.setPosition(OKX_EWY_INST_ID, 'long', '95', '100'); // 本地 120 vs 远端 95 (>20% 失配)
  case1.fake.indexes[OKX_KORU_ULY] = { idxPx: '56.000', tsOffsetMs: -100 };
  const beforeMismatch = case1.fake.count('POST /api/v5/trade/order');
  await case1.engine.refreshMarket(signal());
  await case1.engine.evaluateAutoRebalance(signal());
  assert.equal(case1.fake.count('POST /api/v5/trade/order'), beforeMismatch, '台账失配必须零发单');
  const st1 = case1.engine.stateView();
  assert.equal(st1.position.status, 'attention');
  assert.equal(st1.rebalanceState.lastOutcome, 'blocked_mismatch');

  // 2. 拆批调仓中途首单超时 -> 停发续批、转 attention、锁当日 nyDate
  const case2 = await setupWithOpenPosition(t, Date.UTC(2026, 11, 24, 17, 40, 0)); // 12/24 半日市窗口内
  const cfg2 = case2.engine.stateView().config;
  case2.engine.saveConfig({
    expectedRevision: cfg2.revision,
    config: {
      autoRebalanceEnabled: true,
      rebalanceMaxOrderNotionalUsd: 1_500, // 逼出多批
      rebalanceMaxSlicesPerRound: 4,
    },
  }, 'req-unc-cfg', 'sess-1');
  case2.fake.indexes[OKX_KORU_ULY] = { idxPx: '60.000', tsOffsetMs: -100 }; // 目标 EWY = 14400，delta = +2400（2 批）
  case2.fake.placeOrderFaultQueue.push({ instId: OKX_EWY_INST_ID, kind: 'timeout', createRemote: false });

  const beforeUnc = case2.fake.count('POST /api/v5/trade/order');
  await case2.engine.refreshMarket(signal());
  await case2.engine.evaluateAutoRebalance(signal());

  const sentDuringReb = case2.fake.count('POST /api/v5/trade/order') - beforeUnc;
  assert.equal(sentDuringReb, 1, '首单 uncertain 后必须立即停发续批，绝不重发或发第 2 批');
  const st2 = case2.engine.stateView();
  assert.equal(st2.position.status, 'attention');
  assert.equal(st2.rebalanceState.lastAutoNyDate, '2026-12-24', '中途 uncertain 须锁定当日 nyDate 防止重复自动触发');
  assert.ok(case2.alerts.length > 0, '中途 uncertain 须发出故障告警');
});

test('B-P1-2：调仓规划期间关闭自动开关或并发全平 -> 拿锁后复核终止零发单；acquireUidLock 后 store 异常必释放 UID 锁', async t => {
  // 1. 规划期间关闭 autoRebalanceEnabled -> 拿锁复核终止且零发单
  const toggleCase = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0));
  const cfg1 = toggleCase.engine.stateView().config;
  toggleCase.engine.saveConfig({
    expectedRevision: cfg1.revision,
    config: { autoRebalanceEnabled: true },
  }, 'req-bp12-toggle-cfg', 'sess-1');
  toggleCase.fake.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  await toggleCase.engine.refreshMarket(signal());

  const ordersBeforeToggle = toggleCase.fake.count('POST /api/v5/trade/order');
  toggleCase.fake.script('GET /api/v5/account/balance', () => {
    const rev = toggleCase.engine.stateView().config.revision;
    toggleCase.engine.saveConfig({
      expectedRevision: rev,
      config: { autoRebalanceEnabled: false },
    }, 'req-bp12-toggle-off', 'sess-1');
    return null;
  });
  await toggleCase.engine.evaluateAutoRebalance(signal());
  assert.equal(
    toggleCase.fake.count('POST /api/v5/trade/order'),
    ordersBeforeToggle,
    '调仓规划期间关闭自动开关后拿锁复核必须终止且零发单',
  );
  assert.equal(cmp(toggleCase.engine.stateView().position.ewyQty, '120'), 0);

  // 2. 规划期间并发完成全平 -> 拿锁复核发现 flat/revision 变化立即终止且零发调仓单
  const closeRace = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0));
  const cfg2 = closeRace.engine.stateView().config;
  closeRace.engine.saveConfig({
    expectedRevision: cfg2.revision,
    config: { autoRebalanceEnabled: true },
  }, 'req-bp12-close-cfg', 'sess-1');
  closeRace.fake.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  await closeRace.engine.refreshMarket(signal());

  let ordersAfterConcurrentClose = 0;
  closeRace.fake.script('GET /api/v5/account/balance', async () => {
    const closePrev = await closeRace.engine.previewClose({
      fullClose: true,
      sliceEwyNotionalUsd: 15_000,
      slippageBp: 35,
      maxChaseTicks: 5,
      maxRepostsPerSlice: 5,
      sliceIntervalSec: 1,
    }, signal());
    const closed = await closeRace.engine.executeClose({ previewId: closePrev.previewId }, 'req-bp12-fullclose', 'sess-1', signal());
    assert.equal(closed.position.status, 'flat');
    ordersAfterConcurrentClose = closeRace.fake.count('POST /api/v5/trade/order');
    return null;
  });
  await closeRace.engine.evaluateAutoRebalance(signal());
  assert.ok(ordersAfterConcurrentClose > 0);
  assert.equal(
    closeRace.fake.count('POST /api/v5/trade/order'),
    ordersAfterConcurrentClose,
    '调仓规划期间并发完成全平后严禁再发出单边调仓买单',
  );
  assert.equal(closeRace.engine.stateView().position.status, 'flat');

  // 3. acquireUidLock 后 store.getLedgerState() 抛出异常 -> UID 锁必须释放，不发生永久死锁
  const lockDir = makeTempDir('tp-okx-koru-bp12-lock-');
  const lockFake = new FakeOkxKoru(Date.UTC(2026, 11, 23, 20, 40, 0));
  lockFake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '1000', tsOffsetMs: -100 };
  lockFake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  lockFake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  lockFake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const realStore = openOkxKoruStore(lockDir, () => lockFake.clock);
  let armFailAfterLock = false;
  let failLedgerReadOnce = false;
  let lockHeld = false;
  let releaseCount = 0;

  const wrappedStore = {
    ...realStore,
    getLedgerState() {
      if (failLedgerReadOnce) {
        failLedgerReadOnce = false;
        throw new Error('simulated sqlite error immediately after acquireUidLock');
      }
      return realStore.getLedgerState();
    },
  };

  const lockEngine = createOkxKoruEngine({
    dataDir: lockDir,
    store: wrappedStore,
    fetchImpl: (url, init) => lockFake.fetch(url, init),
    now: () => lockFake.clock,
    acquireUidLock: () => {
      if (lockHeld) throw new ContractError(409, 'uid_lock_busy', 'UID 锁未释放');
      lockHeld = true;
      if (armFailAfterLock) {
        armFailAfterLock = false;
        failLedgerReadOnce = true;
      }
      return {
        release: () => {
          lockHeld = false;
          releaseCount += 1;
        },
      };
    },
    sleep: async (ms) => { lockFake.clock += ms; },
  });
  t.after(() => { lockEngine.close(); realStore.close(); removeTempDir(lockDir); });

  await lockEngine.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await lockEngine.refreshMarket(signal());
  const openPrev = await lockEngine.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 12_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await lockEngine.executeOpen({ previewId: openPrev.previewId }, 'req-bp12-lock-open', 'sess-1', signal());

  lockFake.indexes[OKX_KORU_ULY] = { idxPx: '56.000', tsOffsetMs: -100 };
  await lockEngine.refreshMarket(signal());
  const rebPrev = await lockEngine.previewRebalance({}, signal());

  const releasesBefore = releaseCount;
  armFailAfterLock = true;
  await assert.rejects(
    () => lockEngine.executeRebalance({ previewId: rebPrev.previewId }, 'req-bp12-lock-reb', 'sess-1', signal()),
    /simulated sqlite error immediately after acquireUidLock/,
  );
  assert.equal(lockHeld, false, 'acquireUidLock 后 store 异常必须立即释放 UID 锁');
  assert.ok(releaseCount > releasesBefore, 'release() 必须被执行');

  // 验证后续操作能正常获取 UID 锁而不报 409 uid_lock_busy
  const recAfter = await lockEngine.reconcile('req-bp12-lock-rec', 'sess-1', signal());
  assert.equal(recAfter.job.status, 'completed');
});

test('B-P1-6：getDiscountRealizedPct=85 超默认 80% 阈值阻断 add_long_ewy（blocked_discount），按 L084 放行 reduce_long_ewy', async t => {
  const { fake, engine } = await setupWithOpenPosition(t, Date.UTC(2026, 11, 23, 20, 40, 0), {
    getDiscountRealizedPct: () => 85,
  });

  const cfg0 = engine.stateView().config;
  engine.saveConfig({
    expectedRevision: cfg0.revision,
    config: { autoRebalanceEnabled: true },
  }, 'req-bp16-cfg', 'sess-1');

  // 1. 贴水已兑现 85% >= 80% -> 加多调仓被 blocked_discount 阻断，零发单
  fake.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  const ordersBefore = fake.count('POST /api/v5/trade/order');
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());
  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBefore, '贴水兑现超阈值时加多必须零发单');
  assert.equal(engine.stateView().rebalanceState.lastOutcome, 'blocked_discount');

  // 2. 同等 85% 贴水下行情回落触发减多 -> 按 L084 放行，不受 blocked_discount 阻断
  fake.indexes[OKX_KORU_ULY] = { idxPx: '42.000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '41.950', ask: '41.970', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.clock += 2_000;
  await engine.refreshMarket(signal());
  await engine.evaluateAutoRebalance(signal());

  const afterReduce = engine.stateView();
  assert.equal(afterReduce.rebalanceState.lastOutcome, 'completed', 'L084 减多调仓不得被贴水兑现阈值阻断');
  assert.ok(cmp(afterReduce.position.ewyQty, '120') < 0, '减多调仓应成功减仓 EWY');
});
