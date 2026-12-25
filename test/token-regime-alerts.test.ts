// 币种阶段与见顶见底研判（tokenRegime）飞书告警引擎单元测试：
// 覆盖 4 类告警触发、CEX 内部归集屏蔽与大额充所幂等去重、同集合按币 OI 骤降校验、
// 资金费率坍塌多所校验、冷却抑制、409 stale_revision 乐观锁、测试卡片 60s 冷却。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createAlertInfra, type AlertInfraInput } from '../src/service/alerts-assembly.ts';
import { createNotifier, MONITOR_OUTBOX_FILE } from '../src/service/feishu.ts';
import { fundingArbCategory, tokenRegimeCategory } from '../src/service/feishu-alerts.ts';
import type { FeishuCard } from '../src/service/feishu-card.ts';
import { openFundingArb } from '../src/service/funding-arb.ts';
import { createServiceLifecycle } from '../src/service/lifecycle.ts';
import { createSummary } from '../src/service/summary.ts';
import { openTokenRegime } from '../src/service/token-regime.ts';
import {
  createTokenRegimeAlertEngine,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
} from '../src/token-regime/alerts.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import { createTokenRegimeClients } from '../src/token-regime/clients.ts';
import { TOKEN_REGIME_DB_FILE } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import type { OnchainTransferRecord } from '../src/token-regime/types.ts';
import { withTempDir } from './helpers/temp-dir.ts';

function setupEngine(initialNow = Date.UTC(2026, 11, 11, 12, 0, 0)) {
  let clock = initialNow;
  const store = createTokenRegimeStore();
  const sent: Array<{ text: string; card?: FeishuCard }> = [];
  const sentTests: Array<{ text: string; card?: FeishuCard }> = [];
  const engine = createTokenRegimeAlertEngine({
    store,
    robotName: '测试监控机器人',
    notify: (text, card) => {
      sent.push({ text, card });
      return true;
    },
    sendTest: async (text, card) => {
      sentTests.push({ text, card });
    },
    now: () => clock,
  });

  // 启用告警
  engine.saveConfig({
    expectedRevision: 0,
    config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true },
  });

  return {
    store,
    engine,
    sent,
    sentTests,
    getNow: () => clock,
    advance: (ms: number) => { clock += ms; },
  };
}

function switchClients(now: () => number, readPrice: () => number) {
  const clients = createTokenRegimeClients({ now, fetchImpl: async () => Response.json([]) });
  clients.fetchBulkPerpMarkets = async () => ({
    rows: [
      { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: readPrice(), change24hPct: 12, fundingRate8h: 0.00072,
        fundingAnnualizedPct: 78.8, oiCoin: 40_000, oiUsd: 55_000, volume24hUsd: 200_000, updatedAt: now() },
      { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: readPrice(), change24hPct: 12, fundingRate8h: 0.00025,
        fundingAnnualizedPct: 27.4, oiCoin: 10_000, oiUsd: 13_000, volume24hUsd: 50_000, updatedAt: now() },
    ], venueStatus: {},
  });
  clients.fetchTokenPerpHistory = async () => [];
  clients.fetchBinanceOpenInterestBatch = async () => new Map();
  return clients;
}

function seedSwitch(store: ReturnType<typeof createTokenRegimeStore>, t0: number) {
  store.saveWatchedToken({ symbol: 'STRN', chains: [] }, t0);
  store.upsertPerpBars(Array.from({ length: 29 }, (_, i) => ({
    tokenId: 'strn', exchange: 'binance', interval: '1h' as const, bucketTs: t0 - (28 - i) * 3_600_000,
    closePrice: 1 + i * 0.02, oiCoin: 100 + i * 3, oiUsd: 150, fundingRate8h: 0.0001, volumeUsd: 1000,
  })));
}

for (const withMain of [false, true]) {
  test(`#278 #234 行情队列启动时锁定，保留原目标与阶段键，恢复后仅入队一次（主机器人=${withMain}）`, async () => {
    await withTempDir('tp-regime-locked-', async dir => {
      let clock = Date.UTC(2026, 11, 20, 12), price = 1.56;
      const monitorFile = join(dir, MONITOR_OUTBOX_FILE);
      const main = new DatabaseSync(':memory:');
      main.exec('CREATE TABLE events (seq INTEGER PRIMARY KEY)');
      const lock = new DatabaseSync(monitorFile);
      let sendAttempts = 0;
      const open = () => {
        const lifecycle = createServiceLifecycle();
        const log = () => {};
        const alerts = createAlertInfra({
          dir, lifecycle, log, db: main, executor: {} as AlertInfraInput['executor'],
          config: { host: null, port: 0, secretsFile: '', budget: { limitPerMinute: 1 } },
          secrets: {
            accounts: new Map(), feishu: withMain ? { webhook: 'https://example.invalid/main', secret: null } : null,
            feishuMonitor: { webhook: 'https://example.invalid/monitor', secret: null },
          },
          hasOptionsIv: false, hasApyx: false, hasFundingArb: true, hasTokenRegime: true,
          notifyFetch: async () => { sendAttempts++; throw new Error('离线测试禁止真实发送'); },
          createNotifier: opts => createNotifier({ ...opts, now: () => clock, log }), createSummary,
          chainArbNotificationExpiry: () => null, alertGroups: () => new Set(['token-regime', 'funding-arb']),
        });
        const store = createTokenRegimeStore({ dir });
        const service = openTokenRegime(dir, {
          store, clients: switchClients(() => clock, () => price), now: () => clock, debounceRounds: 1,
        }, { log, ...alerts.monitorOutboxHooks(tokenRegimeCategory) });
        const funding = openFundingArb(dir, {
          enableExternalFallback: false, asyncHydrate: false, now: () => clock,
        }, { log, ...alerts.monitorOutboxHooks(fundingArbCategory) });
        const sample = async () => {
          clock += 60_000;
          return (await service.views.refresh()).state.watchlist[0]!.regime;
        };
        return {
          alerts, store, service, funding, sample,
          close: async () => { funding.close(); service.close(); await lifecycle.closeAll({ mode: 'rollback' }); },
        };
      };
      lock.exec('BEGIN EXCLUSIVE');
      let stack = open();
      try {
        assert.match(stack.alerts.monitorOutboxError!, /locked/);
        lock.exec('ROLLBACK');
        seedSwitch(stack.store, clock);
        const tokenSaved = stack.service.views.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true,
          watchRegimes: ['high_washout'], oiDrop1hPct: null, oiDrop4hPct: null } });
        const fundingSaved = stack.funding.views.saveAlerts({ expectedRevision: 0, config: stack.funding.views.alertsView().config });
        for (const view of [tokenSaved, fundingSaved, stack.service.views.state().alerts,
          stack.service.views.alertsView(), stack.funding.views.alertsView()]) {
          assert.equal(view.robotName, '行情告警机器人');
          assert.equal(view.robotAvailable, false, '已配置但出站库不可用');
        }
        for (const views of [stack.service.views, stack.funding.views]) {
          await assert.rejects(views.testAlert(), (e: unknown) => e instanceof ContractError && e.status === 503
            && e.code === 'outbox_unavailable' && /队列不可用/.test(e.message));
        }
        assert.equal(sendAttempts, 0);
        assert.equal(await stack.sample(), 'controlled_markup');
        price = 1.38;
        assert.equal(await stack.sample(), 'high_washout');
        assert.equal(stack.service.views.alertsView().history[0]?.delivered, 'failed');
        assert.equal(stack.store.getAlertStates().has('regime_switch:strn:high_washout'), false);
        const key = stack.store.pendingRegimeSwitches('strn')[0]!.eventKey;
        assert.equal(stack.alerts.monitorOutboxHooks(fundingArbCategory).monitorNotify?.('机会', undefined, ['fa:locked']), false);
        assert.equal(stack.alerts.monitorRobot?.name ?? null, withMain ? '主告警机器人' : null, '其他模块回退策略保留');
        await stack.close();
        stack = open();
        assert.equal(stack.alerts.monitorOutboxError, null);
        for (const views of [stack.service.views, stack.funding.views]) {
          assert.equal(views.alertsView().robotName, '行情告警机器人');
          assert.equal(views.alertsView().robotAvailable, true);
        }
        assert.equal(stack.service.views.state().alerts.robotAvailable, true);
        assert.equal(await stack.sample(), 'high_washout');
        assert.equal(await stack.sample(), 'high_washout');
        assert.deepEqual(stack.store.pendingRegimeSwitches('strn'), []);
        assert.equal(lock.prepare('SELECT COUNT(*) n FROM once WHERE key = ?').get(key)?.n, 1);
        assert.equal(lock.prepare('SELECT COUNT(*) n FROM outbox').get()?.n, 1);
        assert.equal(sendAttempts, 0);
        const general = new DatabaseSync(join(dir, 'notify.sqlite'));
        try {
          assert.equal(general.prepare('SELECT COUNT(*) n FROM outbox').get()?.n, 0, '禁止跨队列重投');
          assert.equal(general.prepare('SELECT COUNT(*) n FROM once').get()?.n, 0);
        } finally { general.close(); }
      } finally {
        await stack.close();
        lock.close();
        main.close();
      }
    });
  });
}

for (const fault of ['false', 'throw', 'ack', 'rapid', 'history'] as const) {
  test(`#278 真实阶段采样与双库交接，故障 ${fault} 后按原事件恢复，成功重启不重复`, async () => {
    await withTempDir('tp-regime-switch-', async dir => {
      const t0 = Date.UTC(2026, 11, 20, 12);
      let clock = t0, price = 1.56;
      let reject = fault === 'false' || fault === 'rapid';
      const keys: string[] = [];
      const open = (withRobot = true) => {
        const store = createTokenRegimeStore({ dir });
        const clients = switchClients(() => clock, () => price);
        const notifier = createNotifier({
          file: join(dir, MONITOR_OUTBOX_FILE),
          feishu: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook', secret: null },
          events: () => [], latestSeq: () => 0, now: () => clock, log: () => {},
          fetchImpl: async () => { throw new Error('离线测试禁止真实发送'); },
        });
        const feed = createTokenRegimeFeed({
          store, clients, now: () => clock, debounceRounds: 1, alertRobotName: withRobot ? 'offline' : null,
          alertNotify: (text, card, eventKeys) => {
            keys.push(eventKeys?.[0] ?? '');
            return !reject && notifier.enqueue(text, { card, category: tokenRegimeCategory(text, card), onceKeys: eventKeys }).accepted;
          },
        });
        return { feed, store, close: () => { feed.close(); notifier.close(); } };
      };
      let stack = open();
      const db = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      const queue = new DatabaseSync(join(dir, MONITOR_OUTBOX_FILE));
      const queued = () => queue.prepare('SELECT text, card_json FROM outbox ORDER BY id').all();
      const sample = async (next: number) => {
        clock += 60_000;
        price = next;
        return (await stack.feed.pollOnce()).watchlist[0]!.regime;
      };
      try {
        seedSwitch(stack.store, t0);
        stack.feed.saveAlerts({ expectedRevision: 0, config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true,
          watchRegimes: ['controlled_markup', 'high_washout'], oiDrop1hPct: null, oiDrop4hPct: null } });
        assert.equal(await sample(1.56), 'controlled_markup');
        if (fault === 'history') {
          db.exec("CREATE TRIGGER fail BEFORE INSERT ON regime_history BEGIN SELECT RAISE(ABORT, 'history'); END");
          assert.equal(await sample(1.38), 'controlled_markup');
          assert.equal(queued().length, 0);
          db.exec('DROP TRIGGER fail');
        }
        if (fault === 'throw') queue.exec("CREATE TRIGGER fail BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'outbox'); END");
        if (fault === 'ack') db.exec("CREATE TRIGGER fail BEFORE INSERT ON alert_history BEGIN SELECT RAISE(ABORT, 'ack'); END");
        assert.equal(await sample(1.38), 'high_washout');
        assert.equal(stack.store.listRegimeHistory('strn').length, 1);
        assert.equal(queued().length, fault === 'ack' || fault === 'history' ? 1 : 0);
        assert.match(keys[0]!, /^token-regime:switch:/);
        if (fault !== 'history') {
          assert.equal(stack.store.pendingRegimeSwitches('strn')[0]?.eventKey, keys[0]);
          assert.equal(stack.store.getAlertStates().has('regime_switch:strn:high_washout'), false);
        }
        if (fault === 'rapid') {
          assert.equal(await sample(1.56), 'controlled_markup');
          assert.equal(await sample(1.38), 'high_washout');
          assert.equal(stack.store.pendingRegimeSwitches('strn').length, 3);
        }
        if (fault === 'throw') queue.exec('DROP TRIGGER fail');
        if (fault === 'ack') db.exec('DROP TRIGGER fail');
        reject = false;
        if (fault === 'throw') {
          stack.close();
          stack = open(false);
          await sample(1.38);
          assert.equal(stack.store.pendingRegimeSwitches('strn').length, 1, '机器人暂缺不能吞掉旧事件');
          assert.equal(queued().length, 0);
        }
        if (fault !== 'false') { stack.close(); stack = open(); }
        stack.feed.stateView();
        assert.equal(queued().length, fault === 'ack' || fault === 'history' ? 1 : 0, '只读请求不补发');
        assert.equal(await sample(1.38), 'high_washout');
        if (fault !== 'history') assert.equal(keys[0], keys[1]);
        assert.equal(stack.store.pendingRegimeSwitches('strn').length, 0);
        const expected = fault === 'rapid' ? 2 : 1;
        assert.equal(queued().length, expected);
        assert.equal(stack.feed.alertsView().history.filter(r => r.delivered === 'sent').length, expected);
        assert.equal(new Set(keys).size, expected, '同目标冷却内不重复，另一目标单独补交');
        assert.match(String(queued()[0]!.card_json), /切换价 \$1\.3800/);
        stack.close();
        stack = open();
        await sample(1.38);
        assert.equal(queued().length, expected);
      } finally {
        db.close();
        queue.close();
        stack.close();
      }
    });
  });
}

test('乐观锁保存：expectedRevision 不一致返回 409 stale_revision', () => {
  const { engine, store } = setupEngine();
  assert.equal(engine.view().revision, 1);

  assert.throws(
    () => engine.saveConfig({ expectedRevision: 0, config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true } }),
    err => err instanceof ContractError && err.status === 409 && err.code === 'stale_revision',
  );

  const next = engine.saveConfig({
    expectedRevision: 1,
    config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true, cooldownMinutes: 15 },
  });
  assert.equal(next.revision, 2);
  assert.equal(next.config.cooldownMinutes, 15);
  store.close();
});

test('4 类告警触发、去重、防误报与冷却', () => {
  const { engine, sent, getNow, advance, store } = setupEngine();
  const txHash1 = `0x${'ab'.repeat(32)}`;
  const txHashInternal = `0x${'cd'.repeat(32)}`;

  const mmInflowTx: OnchainTransferRecord = {
    chainId: 1,
    tokenId: 'ondo',
    tokenAddress: '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3',
    txHash: txHash1,
    logIndex: 3,
    blockNumber: 22_000_000,
    timestamp: getNow() - 60_000,
    fromAddress: '0x1111111111111111111111111111111111111111',
    toAddress: '0x28c6c06298d514db089934071355e5743bf21d60',
    amountTokens: 100_000,
    usdValue: 180_000,
    flowType: 'cex_inflow',
    fromTagType: 'market_maker',
    fromLabel: '做市商 A',
    toTagType: 'cex_hot',
    toLabel: 'Binance 14',
    exchangeName: 'Binance',
  };

  const internalRebalanceTx: OnchainTransferRecord = {
    ...mmInflowTx,
    txHash: txHashInternal,
    logIndex: 4,
    usdValue: 900_000,
    flowType: 'internal_cex_rebalance',
    fromTagType: 'cex_hot',
    fromLabel: 'Binance 15',
  };

  // 第 1 轮：同时触发阶段切换 + 做市商大额充所 + 1h 净充所 + OI 骤降 + 资金费率坍塌（内部归集不得触发）
  const emitted1 = engine.evaluateToken({
    tokenId: 'ondo',
    symbol: 'ONDO',
    now: getNow(),
    price: 1.8,
    regimeSwitch: {
      from: 'controlled_markup',
      to: 'distribution_warning',
      prevDurationMs: 6 * 3_600_000,
      evidences: [{ id: 'e1', dimension: 'onchain', stance: 'supporting', summary: '做市商大额充所 $180k', measuredAt: getNow() }],
    },
    recentTransfers: [mmInflowTx, internalRebalanceTx],
    cexInflow1hNetUsd: 180_000,
    oiNowByVenue: { binance: 75, okx: 75 },
    oi1hAgoByVenue: { binance: 100, okx: 100 }, // 同集合 -25% 同时命中 1h(-15%) 与 4h(-22%)，且单所 >= 10%
    oi4hAgoByVenue: { binance: 100, okx: 100 },
    venueFunding: [
      { exchange: 'binance', current8h: -0.00005, prev4hAvg8h: 0.0006 },
      { exchange: 'okx', current8h: 0.0, prev4hAvg8h: 0.00055 },
    ],
  });

  const kinds1 = emitted1.map(e => e.kind);
  assert.ok(kinds1.includes('regime_switch'));
  assert.ok(kinds1.includes('cex_inflow_large'));
  assert.ok(kinds1.includes('oi_sharp_drop'));
  assert.ok(kinds1.includes('funding_collapse'));
  // 确保 CEX 内部归集 $900k 未触发
  assert.equal(sent.some(s => s.text.includes('900')), false);
  // 确保卡片不含完整 64 位 txHash
  for (const item of sent) {
    assert.equal(JSON.stringify(item.card).includes(txHash1), false, '卡片不得含完整 64 位哈希');
    assert.equal(item.card?.schema, '2.0');
  }

  // 第 2 轮（5 分钟后，在 30 分钟冷却内）：相同 txHash 和冷却中规则绝不重复触发
  advance(5 * 60_000);
  const emitted2 = engine.evaluateToken({
    tokenId: 'ondo',
    symbol: 'ONDO',
    now: getNow(),
    price: 1.75,
    regimeSwitch: {
      from: 'controlled_markup',
      to: 'distribution_warning',
      prevDurationMs: 6 * 3_600_000,
      evidences: [],
    },
    recentTransfers: [mmInflowTx],
    cexInflow1hNetUsd: 180_000,
    oiNowByVenue: { binance: 75, okx: 75 },
    oi1hAgoByVenue: { binance: 100, okx: 100 },
    oi4hAgoByVenue: { binance: 100, okx: 100 },
    venueFunding: [
      { exchange: 'binance', current8h: -0.00005, prev4hAvg8h: 0.0006 },
      { exchange: 'okx', current8h: 0.0, prev4hAvg8h: 0.00055 },
    ],
  });
  assert.equal(emitted2.length, 0, '冷却期与已报 txHash 必须静默');

  // 验证缺腿 OI 不会误触发 OI 骤降告警（即使冷却已过）
  advance(35 * 60_000);
  const emittedMissingLeg = engine.evaluateToken({
    tokenId: 'ondo',
    symbol: 'ONDO',
    now: getNow(),
    price: 1.75,
    regimeSwitch: null,
    recentTransfers: [],
    cexInflow1hNetUsd: 0,
    oiNowByVenue: { binance: 100 }, // okx 断源缺失，binance 持平
    oi1hAgoByVenue: { binance: 100, okx: 100 },
    oi4hAgoByVenue: { binance: 100, okx: 100 },
    venueFunding: [
      // 仅 1 家毛刺不触发（2 家有效源须至少 2 家确认）
      { exchange: 'binance', current8h: -0.0001, prev4hAvg8h: 0.0006 },
      { exchange: 'okx', current8h: 0.0005, prev4hAvg8h: 0.00055 },
    ],
  });
  assert.equal(emittedMissingLeg.length, 0, '缺腿 OI 与单所费率毛刺均不得触发告警');
  store.close();
});

test('测试卡片直发与 60 秒冷却', async () => {
  const { engine, sentTests, advance, store } = setupEngine();
  const r1 = await engine.sendTestCard();
  assert.equal(r1.ok, true);
  assert.equal(r1.robot, '测试监控机器人');
  assert.equal(sentTests.length, 1);

  await assert.rejects(
    () => engine.sendTestCard(),
    err => err instanceof ContractError && err.status === 429 && err.code === 'cooldown',
  );

  advance(61_000);
  const r2 = await engine.sendTestCard();
  assert.equal(r2.ok, true);
  assert.equal(sentTests.length, 2);
  store.close();
});
