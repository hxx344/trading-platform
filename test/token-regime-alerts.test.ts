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
  ALPHA_CONTROL_CANDIDATE_COOLDOWN_MS,
  createTokenRegimeAlertEngine,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
  parseTokenRegimeAlertConfig,
} from '../src/token-regime/alerts.ts';
import {
  classifyAlphaHolderBuckets,
  evaluateAlphaControlToken,
  type AlphaControlRecord,
  type AlphaRawHolderInput,
} from '../src/token-regime/alpha-control-rules.ts';
import type { AlphaControlClients } from '../src/token-regime/alpha-control-clients.ts';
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

function makeAlphaCandidateRecord(now: number, overrides: Partial<{
  alphaKey: string;
  symbol: string;
  contractAddress: string;
  ageDays: number;
  fdvUsd: number;
  mintable: boolean;
}> = {}): AlphaControlRecord {
  const contractAddress = overrides.contractAddress ?? '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa';
  const symbol = overrides.symbol ?? 'BTW';
  const alphaKey = overrides.alphaKey ?? `bsc:${contractAddress}`;
  const ageDays = overrides.ageDays ?? 62;
  const fdvUsd = overrides.fdvUsd ?? 120_000_000;
  const holders: AlphaRawHolderInput[] = [
    { address: '0x76d7753100000000000000000000000000000001', pct: 80.0, amount: 8_000_000_000, isContract: true, nonce: 1, label: 'ETH Vesting Vault' },
    { address: '0xcd3e5e5c00000000000000000000000000000002', pct: 12.1, amount: 1_210_000_000, isContract: true, nonce: 1, label: 'Gnosis Safe' },
    { address: '0x7d45571300000000000000000000000000000003', pct: 6.4, amount: 640_000_000, isContract: false, nonce: 0, createTimeMs: now - 30 * 86_400_000 },
    { address: '0x543714f349970cd3b02d6dc6a85ac8641f2bb3a3', pct: 1.0, amount: 100_000_000, isContract: false, nonce: 60 },
  ];
  const { buckets, topHoldersPreview } = classifyAlphaHolderBuckets({
    chainNorm: 'bsc',
    evmChainId: 56,
    holders,
    penetrationSource: 'okx_web3_rpc',
    rpcAttempted: true,
    rpcSucceeded: true,
    holderCount: 44_000,
    fdvUsd,
  });
  return evaluateAlphaControlToken({
    now,
    alphaKey,
    alphaId: 'ALPHA_778',
    symbol,
    name: `${symbol} Token`,
    chainNorm: 'bsc',
    chainIdRaw: '56',
    evmChainId: 56,
    contractAddress,
    decimals: 18,
    listingTime: now - ageDays * 86_400_000,
    onlineTge: true,
    onlineAirdrop: true,
    alphaStatus: 'ACTIVE',
    listingCex: false,
    cexCoinName: null,
    hasPriceMatchedBnSpot: false,
    bnTags: [],
    priceUsd: 0.012,
    marketCapUsd: 24_000_000,
    fdvUsd,
    circulatingSupply: 2_000_000_000,
    totalSupply: 10_000_000_000,
    alphaLiquidityUsd: 400_000,
    alphaVolume24hUsd: 800_000,
    dexLiquidityUsd: 160_000,
    dexVolume24hUsd: 200_000,
    dexTurnoverToLiq24h: 1.25,
    totalSpotVol24hUsd: 1_000_000,
    totalVol24hUsd: 25_000_000,
    holdersCount: 44_000,
    buckets,
    topHoldersPreview,
    security: {
      verdict: overrides.mintable ? 'CRITICAL_TRAP' : 'CLEAN',
      supported: true,
      source: 'goplus_evm',
      isMintable: Boolean(overrides.mintable),
      isHoneypot: false,
      canTakeBackOwnership: false,
      transferPausable: false,
      isBlacklisted: false,
      selfdestruct: false,
      slippageModifiable: false,
      isProxy: false,
      isOpenSource: true,
      buyTaxPct: 0,
      sellTaxPct: 0,
      transferTaxPct: 0,
      holderCount: 44_000,
      criticalReasons: overrides.mintable ? ['可任意增发'] : [],
      cautionReasons: [],
      checkedAt: now,
    },
    perp: {
      windowStage: 'window_b',
      hasBinancePerp: true,
      perpVenues: ['Binance', 'Bybit'],
      totalOiUsd: 8_500_000,
      totalPerpVol24hUsd: 24_000_000,
      oiToMcPct: 35.4,
      oiToFdvPct: 7.1,
      minFunding8h: -0.0007,
      maxFunding8h: -0.0002,
      compressed1hVenues: [],
      perpCollisionIgnored: false,
      gateInDelisting: false,
      venueQuotes: [
        { venue: 'Binance', symbol: `${symbol}USDT`, price: 0.012, oiUsd: 5_500_000, volume24hUsd: 16_000_000, fundingRate8h: -0.0007, fundingIntervalHours: 8, compressed1h: false },
        { venue: 'Bybit', symbol: `${symbol}USDT`, price: 0.012, oiUsd: 3_000_000, volume24hUsd: 8_000_000, fundingRate8h: -0.0002, fundingIntervalHours: 8, compressed1h: false },
      ],
    },
    krw: {
      krwSpotVol24hUsd: 0,
      krwSpotSharePct: 0,
      krwTotalVolSharePct: 0,
      krwPremiumPct: null,
      upbitWarning: false,
      krwCollisionIgnored: false,
      venues: [],
    },
    cycle: {
      source: 'Binance-Perp',
      days: ageDays,
      firstDate: '2026-10-28',
      ath: 0.032,
      athDate: '2026-11-02',
      atl: 0.011,
      atlDate: '2026-12-20',
      rawMaxPumpX: 2.9,
      cleanMaxPumpX: 2.4,
      closeMaxPumpX: 2.1,
      closeLowDate: '2026-10-29',
      closeHighDate: '2026-11-02',
      runupFrom180dLowX: 1.1,
      athDrawdownPct: -61.5,
      pricePos30dPct: 14.0,
      volRatio7dToPeakPct: 8.5,
      isGraveyard: false,
      isExtended180d: false,
      isSuffocatedWashout: true,
    },
    unlockLinkage: {
      watchedTokenId: null,
      externalReal30dPct: null,
      externalReal90dPct: null,
      externalReal90dTokens: 0,
      nominal90dTokens: 0,
      nextRealUnlockAt: null,
    },
    discoveredAt: now,
    deepScannedAt: now,
  });
}

test('Alpha 45–90d 高控盘候选入池飞书告警：默认关闭、旧库兼容、24h 持久化冷却、暂停不发、命中 token-regime-progress 路由', async () => {
  await withTempDir('tp-alpha-alerts-', async dir => {
    let clock = Date.UTC(2026, 11, 29, 10, 0, 0);
    const fullAddr = '0x444045b0ee1ee319a660a5e3d604ca0ffa35acaa';

    // 1) 验证旧库反序列化缺失 alphaControlCandidateEnabled 键时平滑回落 false，且接口缺失该键同样兼容
    {
      const initStore = createTokenRegimeStore({ dir });
      initStore.close();
      const rawDb = new DatabaseSync(join(dir, TOKEN_REGIME_DB_FILE));
      try {
        const legacyConfig = { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG };
        delete (legacyConfig as Partial<typeof legacyConfig>).alphaControlCandidateEnabled;
        rawDb.prepare('INSERT INTO alert_config (id, revision, json, updated_at) VALUES (1, 1, ?, ?)').run(
          JSON.stringify(legacyConfig),
          clock,
        );
      } finally {
        rawDb.close();
      }
    }

    const legacyParsed = parseTokenRegimeAlertConfig({
      enabled: true,
      regimeSwitchEnabled: true,
      watchRegimes: ['distribution_warning'],
      cexInflowSingleMinUsd: 50_000,
      cexInflow1hNetMinUsd: 150_000,
      oiDrop1hPct: 15,
      oiDrop4hPct: 22,
      fundingCollapseEnabled: true,
      fundingCollapseHigh8hPct: 0.04,
      fundingCollapseDrop8hPct: 0.05,
      cooldownMinutes: 30,
    });
    assert.equal(legacyParsed.alphaControlCandidateEnabled, false);

    const openStack = () => {
      const store = createTokenRegimeStore({ dir });
      const sent: Array<{ text: string; card?: FeishuCard }> = [];
      const engine = createTokenRegimeAlertEngine({
        store,
        robotName: '行情监控机器人',
        notify: (text, card) => {
          sent.push({ text, card });
          return true;
        },
        now: () => clock,
      });
      return { store, engine, sent };
    };

    const s1 = openStack();
    try {
      assert.equal(s1.engine.view().config.alphaControlCandidateEnabled, false, '旧库缺键必须默认关闭');
      const rec = makeAlphaCandidateRecord(clock, { contractAddress: fullAddr });
      assert.equal(rec.verdict, 'candidate');
      assert.equal(rec.inDefaultWindow, true);

      // 总开关开但子开关默认关闭 -> 不发
      s1.engine.saveConfig({
        expectedRevision: 1,
        config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true, alphaControlCandidateEnabled: false },
      });
      assert.equal(s1.engine.evaluateAlphaCandidate(rec, clock), null);
      assert.equal(s1.sent.length, 0);

      // 开启子开关，但暂停采样 -> 不发
      s1.engine.saveConfig({
        expectedRevision: 2,
        config: { ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG, enabled: true, alphaControlCandidateEnabled: true },
      });
      s1.store.saveSampling({ samplingEnabled: false }, clock);
      assert.equal(s1.engine.evaluateAlphaCandidate(rec, clock), null);
      assert.equal(s1.sent.length, 0);

      // 恢复采样，但窗口外 (30d) 或非 candidate (rejected) -> 不发
      s1.store.saveSampling({ samplingEnabled: true }, clock);
      const outOfWindow = makeAlphaCandidateRecord(clock, { ageDays: 30, alphaKey: 'bsc:0x1111000000000000000000000000000000000001' });
      const rejected = makeAlphaCandidateRecord(clock, { mintable: true, alphaKey: 'bsc:0x2222000000000000000000000000000000000002' });
      assert.equal(outOfWindow.inDefaultWindow, false);
      assert.equal(rejected.verdict, 'rejected');
      assert.equal(s1.engine.evaluateAlphaCandidate(outOfWindow, clock), null);
      assert.equal(s1.engine.evaluateAlphaCandidate(rejected, clock), null);
      assert.equal(s1.sent.length, 0);

      // 45–90d candidate 首次命中 -> 触发飞书 Card 2.0 通知
      const row1 = s1.engine.evaluateAlphaCandidate(rec, clock);
      assert.ok(row1);
      assert.equal(row1.kind, 'alpha_control_candidate');
      assert.equal(row1.delivered, 'sent');
      assert.equal(s1.sent.length, 1);

      // 非 EVM 轻量晋级（45–90d）与 >180d 老币二次洗盘均须显式标注「非 EVM 需人工复核」且独立开关控制
      const nonEvm45 = makeAlphaCandidateRecord(clock, {
        alphaKey: 'solana:So11111111111111111111111111111111111111112',
        symbol: 'SOL45',
        contractAddress: 'So11111111111111111111111111111111111111112',
      });
      const nonEvm45Light = {
        ...nonEvm45,
        chainNorm: 'solana',
        evmChainId: null,
        penetrationStatus: 'non_evm_light' as const,
        nonEvmManualReview: true,
        buckets: {
          ...nonEvm45.buckets,
          penetrationStatus: 'non_evm_light' as const,
          top50LivePct: 97.4,
          estimatedExternalFloatMaxPct: 6.5,
          estimatedExternalFloatMaxUsd: 6_500_000,
        },
      };
      const rowNonEvm = s1.engine.evaluateAlphaCandidate(nonEvm45Light, clock);
      assert.ok(rowNonEvm);
      assert.match((s1.sent[1]!.card!.header as { title: { content: string } }).title.content, /【非EVM需人工复核】/);
      assert.equal(tokenRegimeCategory(s1.sent[1]!.text, s1.sent[1]!.card), 'token-regime-progress');
      assert.equal(s1.sent.length, 2);

      // alphaControlOldWashoutEnabled 默认关闭 -> 不触发老币告警
      assert.equal(s1.engine.view().config.alphaControlOldWashoutEnabled, false);
      const magmaOld = {
        ...nonEvm45Light,
        alphaKey: 'sui:0x9999000000000000000000000000000000000000000000000000000000000498::magma::MAGMA',
        symbol: 'MAGMA',
        chainNorm: 'sui',
        ageDays: 295,
        inDefaultWindow: false,
        trackPool: 'old_washout' as const,
      };
      assert.equal(s1.engine.evaluateAlphaOldWashout(magmaOld, clock), null);
      assert.equal(s1.sent.length, 2);

      // 开启老币洗盘告警 -> 触发并命中 token-regime-progress + 非 EVM 需人工复核 + 24h 冷却
      s1.engine.saveConfig({
        expectedRevision: 3,
        config: {
          ...DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
          enabled: true,
          alphaControlCandidateEnabled: true,
          alphaControlOldWashoutEnabled: true,
        },
      });
      const oldRow = s1.engine.evaluateAlphaOldWashout(magmaOld, clock);
      assert.ok(oldRow);
      assert.equal(oldRow.kind, 'alpha_control_old_washout');
      assert.equal(tokenRegimeCategory(s1.sent[2]!.text, s1.sent[2]!.card), 'token-regime-progress');
      assert.match((s1.sent[2]!.card!.header as { title: { content: string } }).title.content, /^【币种阶段研判·老币二次洗盘入池】\[MAGMA\].*【非EVM需人工复核】$/);
      assert.equal(s1.engine.evaluateAlphaOldWashout(magmaOld, clock + 1000), null, '老币洗盘告警须 24h 冷却');
      assert.equal(s1.sent.length, 3);
      // 还原 sent 数组计数便于后续断言
      s1.sent.splice(1, 2);

      const { text, card } = s1.sent[0]!;
      assert.ok(card);
      assert.equal(card.schema, '2.0');
      const cardHeader = card.header as { template: string; title: { content: string } };
      assert.equal(cardHeader.template, 'turquoise');
      assert.match(cardHeader.title.content, /^【币种阶段研判·高控盘候选入池】\[BTW\]/);
      assert.equal(tokenRegimeCategory(text, card), 'token-regime-progress', '标题必须命中既有 token-regime-progress 路由');
      assert.equal(text.includes(fullAddr), false, '纯文本不得含完整 42 位合约地址');
      assert.equal(JSON.stringify(card).includes(fullAddr), false, '卡片不得含完整 42 位合约地址');
      assert.ok(text.includes('0x4440…acaa'), '应展示 shortHex 短地址');

      // 持久化状态键必须严格为 alpha_control_candidate:${alphaKey}
      const stateKey = `alpha_control_candidate:${rec.alphaKey}`;
      assert.equal(s1.store.getAlertStates().get(stateKey)?.lastTriggeredAt, clock);

      // 同进程 12 小时内重复扫描 -> 冷却拦截
      clock += 12 * 3_600_000;
      assert.equal(s1.engine.evaluateAlphaCandidate(rec, clock), null);
      assert.equal(s1.sent.length, 1);
    } finally {
      s1.store.close();
    }

    // 2) 重启后仍在 24 小时冷却内（已过 18 小时）-> 持久化冷却继续拦截
    clock += 6 * 3_600_000;
    const s2 = openStack();
    try {
      const rec = makeAlphaCandidateRecord(clock, { contractAddress: fullAddr });
      assert.equal(s2.engine.evaluateAlphaCandidate(rec, clock), null, '重启后 24h 冷却必须持久化生效');
      assert.equal(s2.sent.length, 0);

      // 越过 24 小时冷却（再进 6h + 1m）-> 允许再次提醒
      clock += 6 * 3_600_000 + 60_000;
      assert.ok(ALPHA_CONTROL_CANDIDATE_COOLDOWN_MS === 24 * 3_600_000);
      const row2 = s2.engine.evaluateAlphaCandidate(rec, clock);
      assert.ok(row2);
      assert.equal(s2.sent.length, 1);
    } finally {
      s2.store.close();
    }

    // 3) 经 feed.ts 端到端接线验证：深扫命中 candidate 自动回调 alerts.evaluateAlphaCandidate
    const sentViaFeed: Array<{ text: string; card?: FeishuCard }> = [];
    const alphaAddr2 = '0x555045b0ee1ee319a660a5e3d604ca0ffa355555';
    const alphaClients: AlphaControlClients = {
      async fetchDiscoveryBulk() {
        return {
          alphaTokens: [{
            alphaKey: `bsc:${alphaAddr2}`,
            alphaId: 'ALPHA_999',
            tokenId: 'tok-999',
            symbol: 'BTW2',
            name: 'Bitway Two',
            chainIdRaw: '56',
            chainName: 'BSC',
            chainNorm: 'bsc',
            evmChainId: 56,
            contractAddress: alphaAddr2,
            decimals: 18,
            listingTime: clock - 60 * 86_400_000,
            onlineTge: true,
            onlineAirdrop: false,
            listingCex: false,
            cexCoinName: null,
            offline: false,
            offsell: false,
            fullyDelisted: false,
            stockState: false,
            rwaInfo: null,
            alphaStatus: 'ACTIVE',
            priceUsd: 0.012,
            marketCapUsd: 24_000_000,
            fdvUsd: 120_000_000,
            liquidityUsd: 420_000,
            volume24hUsd: 800_000,
            holdersCount: 40_000,
            totalSupply: 10_000_000_000,
            circulatingSupply: 2_000_000_000,
          }],
          bnSpotPriceByBase: new Map(),
          bnMonitoringAssets: new Set(),
          bnTagsByBase: new Map(),
          bitgetPerpsByBase: new Map([['BTW2', {
            symbol: 'BTW2USDT',
            base: 'BTW2',
            priceUsd: 0.012,
            oiCoin: 400_000_000,
            oiUsd: 4_800_000,
            volume24hUsd: 12_000_000,
            fundingRateRaw: -0.0005,
            fundingIntervalHours: 8,
            fundingRate8h: -0.0005,
          }]]),
          bithumbKrwByBase: new Map(),
          bithumbUsdtKrw: 1400,
          upbitKrwMetaByBase: new Map(),
          alphaListOk: true,
          bnSpotOk: true,
          sources: [],
        };
      },
      fetchUpbitTickers: async () => new Map(),
      fetchBinanceOpenInterest: async () => null,
      fetchGoPlusSecurity: async () => ({
        ok: true,
        security: {
          verdict: 'CLEAN',
          supported: true,
          source: 'goplus_evm',
          isMintable: false,
          isHoneypot: false,
          canTakeBackOwnership: false,
          transferPausable: false,
          isBlacklisted: false,
          selfdestruct: false,
          slippageModifiable: false,
          isProxy: false,
          isOpenSource: true,
          buyTaxPct: 0,
          sellTaxPct: 0,
          transferTaxPct: 0,
          holderCount: 40_000,
          criticalReasons: [],
          cautionReasons: [],
          checkedAt: clock,
        },
        fallbackHolders: [],
        error: null,
      }),
      fetchOkxWeb3Holders: async () => ({
        ok: true,
        supported: true,
        holderCount: 40_000,
        holders: [
          { address: '0x76d7753100000000000000000000000000000001', pct: 92.0, amount: 9_200_000_000, label: 'ETH Vesting Vault' },
          { address: '0x7d45571300000000000000000000000000000003', pct: 6.5, amount: 650_000_000 },
        ],
        error: null,
      }),
      fetchEvmAddressProfiles: async () => ({
        ok: true,
        profiles: new Map([
          ['0x76d7753100000000000000000000000000000001', { isContract: true, nonce: 1 }],
          ['0x7d45571300000000000000000000000000000003', { isContract: false, nonce: 0 }],
        ]),
        endpointLabel: 'mock-rpc',
        error: null,
      }),
      fetchDailyKlines: async () => null,
      getSourceStatuses: () => [],
      getCooldownSnapshot: () => ({}),
      close: async () => {},
    };
    const feed = createTokenRegimeFeed({
      dir,
      clients: switchClients(() => clock, () => 1),
      alphaClients,
      now: () => clock,
      alertRobotName: '行情监控机器人',
      alertNotify: (text, card) => {
        sentViaFeed.push({ text, card });
        return true;
      },
    });
    try {
      const res = await feed.refreshAlphaControl();
      assert.equal(res.refreshed, true);
      assert.equal(res.state.counts.candidateInDefaultWindow, 1);
      assert.equal(feed.stateView().kpis.alphaCandidate45_90Count, 1);
      assert.equal(sentViaFeed.length, 1);
      assert.equal(tokenRegimeCategory(sentViaFeed[0]!.text, sentViaFeed[0]!.card), 'token-regime-progress');
    } finally {
      feed.close();
    }
  });
});
