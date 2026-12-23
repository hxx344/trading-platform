import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { keccak256 } from '../src/aster/eip712.ts';
import {
  aggregatePtBuysByTx,
  CAP_YT_ALERT_TEST_COOLDOWN_MS,
  CAP_YT_PT_WINDOW_MS,
  countActiveCapYtAlertRules,
  createCapYtAlertEngine,
  DEFAULT_CAP_YT_ALERT_CONFIG,
  parseCapYtAlertConfig,
  parsePersistedCapYtAlertConfig,
  type CapYtAlertConfig,
  type CapYtAlertPersistence,
  type PtTransferLogEvent,
} from '../src/cap-yt/alerts.ts';
import {
  CAP_YT_CAMPAIGN,
  CAP_YT_CONTRACTS,
  CAP_YT_DB_FILE,
  CAP_YT_MORPHO_CORE_MARKET,
  CAP_YT_URLS,
  ERC20_TRANSFER_TOPIC,
  MORPHO_CREATE_MARKET_TOPIC,
  shortHex,
} from '../src/cap-yt/contracts.ts';
import { createCapYtClients } from '../src/cap-yt/clients.ts';
import { createCapYtFeed } from '../src/cap-yt/feed.ts';
import { capYtHttp } from '../src/cap-yt/http.ts';
import { buildCapYtSnapshot, type CapYtMorphoMarketInput, type CapYtSnapshotView } from '../src/cap-yt/model.ts';
import { createCapYtStore } from '../src/cap-yt/store.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES, readTokenAllows } from '../src/read-token.ts';
import { MAX_ALERT_CARD_BYTES, utf8ByteLength, type FeishuCard } from '../src/service/feishu-card.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';

const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;
const ZERO = '0x0000000000000000000000000000000000000000';
const MARKET = CAP_YT_CONTRACTS.market;
const ROUTER = CAP_YT_CONTRACTS.pendleRouter;
const LIMIT_ROUTER = CAP_YT_CONTRACTS.pendleLimitOrderRouter;
const MORPHO = CAP_YT_CONTRACTS.morphoBlue;
const BUYER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const BUYER_B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const HELPER = '0xcccccccccccccccccccccccccccccccccccccccc';
const ARB = '0xdddddddddddddddddddddddddddddddddddddddd';
const NEW_MARKET_ID = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef';
const NEW_ORACLE = '0x9876543210fedcba9876543210fedcba98765432';

const ptRaw = (n: number): bigint => BigInt(Math.round(n)) * 10n ** 18n;
const txHashOf = (tag: string): string => `0x${tag.padEnd(64, '0').slice(0, 64)}`;

function ev(txHash: string, from: string, to: string, amountPt: number, blockNumber = 22_000_001, logIndex = 0): PtTransferLogEvent {
  return {
    blockNumber,
    logIndex,
    txHash,
    from,
    to,
    amountPtRaw: ptRaw(amountPt),
    amountPt,
  };
}

function makeMorphoMarket(overrides: Partial<CapYtMorphoMarketInput> = {}): CapYtMorphoMarketInput {
  const supplyUsd = overrides.supplyUsd ?? 10;
  const borrowUsd = overrides.borrowUsd ?? 0;
  return {
    marketId: overrides.marketId ?? CAP_YT_MORPHO_CORE_MARKET.marketId,
    label: overrides.label ?? CAP_YT_MORPHO_CORE_MARKET.label,
    isCore: overrides.isCore ?? true,
    listed: overrides.listed ?? true,
    source: overrides.source ?? 'onchain',
    collateralSymbol: overrides.collateralSymbol ?? 'PT-stcUSD',
    loanSymbol: overrides.loanSymbol ?? 'USDC',
    lltv: overrides.lltv ?? CAP_YT_MORPHO_CORE_MARKET.lltv,
    supplyAssets: overrides.supplyAssets ?? supplyUsd,
    borrowAssets: overrides.borrowAssets ?? borrowUsd,
    liquidityAssets: overrides.liquidityAssets ?? Math.max(0, supplyUsd - borrowUsd),
    supplyUsd,
    borrowUsd,
    liquidityUsd: overrides.liquidityUsd ?? Math.max(0, supplyUsd - borrowUsd),
    utilization: overrides.utilization ?? (supplyUsd > 0 ? borrowUsd / supplyUsd : 0),
    supplyApy: overrides.supplyApy ?? 0,
    borrowApy: overrides.borrowApy ?? 0,
    oracle: overrides.oracle ?? CAP_YT_CONTRACTS.morphoPtUsdcOracle,
  };
}

function makeSnapshot(overrides: {
  now?: number;
  impliedApy?: number | null;
  underlyingApy?: number | null;
  pendleOk?: boolean;
  ptPriceUsd?: number | null;
  ytPriceUsd?: number | null;
  morphoMarkets?: CapYtMorphoMarketInput[];
} = {}): CapYtSnapshotView {
  const now = overrides.now ?? Date.UTC(2026, 11, 10, 12, 0, 0);
  return buildCapYtSnapshot({
    now,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsStatus: 'ok',
    positionsError: null,
    storage: { degraded: false, error: null },
    campaign: {
      asOf: new Date(now).toISOString(),
      startMs: CAP_YT_CAMPAIGN.startMs,
      maturityMs: CAP_YT_CAMPAIGN.maturityMs,
      capTotal: 15_000_000,
      ytTotal: 18_750_000,
      holders: 65,
      cumulativeCapAllocated: 1_930_000,
    },
    onchainTotalSupply: 18_860_000,
    market: {
      ytPriceUsd: overrides.ytPriceUsd ?? 0.0307,
      ptPriceUsd: overrides.ptPriceUsd ?? 0.9693,
      syPriceUsd: 1.0947,
      impliedApy: overrides.impliedApy === undefined ? 0.125 : overrides.impliedApy,
      underlyingApy: overrides.underlyingApy === undefined ? 0.053 : overrides.underlyingApy,
      liquidityUsd: 651_300,
      volume24hUsd: 4_150_000,
      totalTvlUsd: 18_860_000,
      capPriceUsd: 0.098,
      capPriceSource: 'Binance',
    },
    wallets: [],
    autoHedges: [],
    manualHedges: [],
    funding: [],
    morphoMarkets: overrides.morphoMarkets ?? [makeMorphoMarket()],
    sources: {
      rpc: { ok: true, at: now, error: null, detail: 'mock-rpc' },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: overrides.pendleOk ?? true, at: now, error: overrides.pendleOk === false ? 'pendle down' : null },
      price: { ok: true, at: now, error: null },
      asset: { ok: true, at: now, error: null },
      morpho: { ok: true, at: now, error: null },
    },
  });
}

test('keccak256 核验 ERC20 Transfer 与 Morpho CreateMarket 事件 topic 常量', () => {
  const transferHex = '0x' + Buffer.from(keccak256(Buffer.from('Transfer(address,address,uint256)'))).toString('hex');
  const createHex = '0x' + Buffer.from(keccak256(Buffer.from('CreateMarket(bytes32,(address,address,address,address,uint256))'))).toString('hex');
  assert.equal(ERC20_TRANSFER_TOPIC, transferHex);
  assert.equal(MORPHO_CREATE_MARKET_TOPIC, createHex);
  assert.equal(shortHex(CAP_YT_MORPHO_CORE_MARKET.marketId, 6, 4), '0x58b0…8181');
});

test('parseCapYtAlertConfig 边界校验、跨字段约束与持久化未知字段兼容', () => {
  const ok = parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true });
  assert.equal(ok.enabled, true);
  assert.equal(countActiveCapYtAlertRules(ok), 15);

  // HTTP 写路径严格拒绝未知字段
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, extra: 1 }), /不支持的字段/);
  // 持久化读路径静默忽略未知字段并回调记录
  const unknown: string[] = [];
  const persisted = parsePersistedCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, futureField: 99 }, k => unknown.push(...k));
  assert.deepEqual(unknown, ['futureField']);
  assert.equal(persisted.cooldownMinutes, 30);

  // 跨字段约束：5m >= single tx，low < high
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, ptBuyTxMinPt: 500_000, ptBuy5mMinPt: 400_000 }), /5 分钟累计买 PT/);
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, impliedApyHighPct: 10, impliedApyLowPct: 10 }), /Implied APY 下限须小于上限/);
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, underlyingApyHighPct: 8, underlyingApyLowPct: 9 }), /Underlying APY 下限须小于上限/);

  // 整数与上下界校验
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, morphoSupplyMinUsd: 999 }), /Morpho 池存款激活门槛/);
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, ptBuyTxMinPt: 10_000.5 }), /整数/);
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, cooldownMinutes: 0 }), /冷却时间/);
  assert.throws(() => parseCapYtAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, hysteresisPct: 25 }), /回差/);
});

test('aggregatePtBuysByTx 覆盖 9 类真实链上流转场景并过滤非买入噪音', () => {
  // 1. Pendle AMM 直接买 PT：Market -> Router -> User
  const tx1 = txHashOf('11');
  const r1 = aggregatePtBuysByTx([
    ev(tx1, MARKET, ROUTER, 300_000, 100, 1),
    ev(tx1, ROUTER, BUYER_A, 300_000, 100, 2),
  ]);
  assert.equal(r1.length, 1);
  assert.equal(r1[0]!.boughtPt, 300_000);
  assert.equal(r1[0]!.routeKind, 'amm');
  assert.equal(r1[0]!.buyerShort, shortHex(BUYER_A, 6, 4));
  assert.equal(ETH_ADDR_RE.test(JSON.stringify({ ...r1[0], txHash: undefined })), false);

  // 2. Mint + 卖 YT 买 PT：0x0 -> Router -> User
  const tx2 = txHashOf('22');
  const r2 = aggregatePtBuysByTx([
    ev(tx2, ZERO, ROUTER, 400_000, 101, 1),
    ev(tx2, ROUTER, BUYER_A, 400_000, 101, 2),
  ]);
  assert.equal(r2.length, 1);
  assert.equal(r2[0]!.boughtPt, 400_000);
  assert.equal(r2[0]!.routeKind, 'mint');

  // 3. Morpho 闪贷循环贷买 PT：Market -> Helper -> MorphoBlue（MorphoBlue 不在剔除集）
  const tx3 = txHashOf('33');
  const r3 = aggregatePtBuysByTx([
    ev(tx3, MARKET, HELPER, 600_000, 102, 1),
    ev(tx3, HELPER, MORPHO, 600_000, 102, 2),
  ]);
  assert.equal(r3.length, 1);
  assert.equal(r3[0]!.boughtPt, 600_000);
  assert.equal(r3[0]!.routeKind, 'morpho_loop');
  assert.equal(r3[0]!.buyerShort, 'Morpho Blue (循环贷/抵押)');

  // 4. Router / Limit Order 撮合买 PT（不触碰 Market 也不铸造）
  const tx4 = txHashOf('44');
  const r4 = aggregatePtBuysByTx([
    ev(tx4, BUYER_B, LIMIT_ROUTER, 260_000, 103, 1),
    ev(tx4, LIMIT_ROUTER, BUYER_A, 260_000, 103, 2),
  ]);
  assert.equal(r4.length, 1);
  assert.equal(r4[0]!.boughtPt, 260_000);
  assert.equal(r4[0]!.routeKind, 'router_limit');

  // 5. 卖出 PT 给 Market（过滤）
  const tx5 = txHashOf('55');
  assert.equal(aggregatePtBuysByTx([
    ev(tx5, BUYER_A, ROUTER, 500_000, 104, 1),
    ev(tx5, ROUTER, MARKET, 500_000, 104, 2),
  ]).length, 0);

  // 6. 添加 LP：0x0 -> Router -> Market（过滤）
  const tx6 = txHashOf('66');
  assert.equal(aggregatePtBuysByTx([
    ev(tx6, ZERO, ROUTER, 500_000, 105, 1),
    ev(tx6, ROUTER, MARKET, 500_000, 105, 2),
  ]).length, 0);

  // 7. 赎回/销毁：User -> 0x0（过滤）
  const tx7 = txHashOf('77');
  assert.equal(aggregatePtBuysByTx([
    ev(tx7, BUYER_A, ZERO, 500_000, 106, 1),
  ]).length, 0);

  // 8. 套利者铸造并立即卖 PT 进 Market：0x0 -> Arb -> Market（Arb 净增量 0，过滤）
  const tx8 = txHashOf('88');
  assert.equal(aggregatePtBuysByTx([
    ev(tx8, ZERO, ARB, 500_000, 107, 1),
    ev(tx8, ARB, MARKET, 500_000, 107, 2),
  ]).length, 0);

  // 9. 普通钱包互转与自转账（过滤）
  const tx9 = txHashOf('99');
  assert.equal(aggregatePtBuysByTx([
    ev(tx9, BUYER_A, BUYER_B, 800_000, 108, 1),
    ev(tx9, BUYER_A, BUYER_A, 800_000, 108, 2),
  ]).length, 0);
});

test('createCapYtAlertEngine：Morpho 冷启动基线、新池上线、放量激活与恢复通知', async () => {
  await withTempDir('tp-cap-yt-alert-morpho-', async dir => {
    let now = Date.UTC(2026, 11, 10, 12, 0, 0);
    const sent: Array<{ text: string; card?: FeishuCard }> = [];
    const store = createCapYtStore({ dir });
    try {
      const engine = createCapYtAlertEngine({
        store,
        robotName: '监控机器人',
        notify: (text, card) => { sent.push({ text, card }); return true; },
        now: () => now,
      });

      // 开启告警
      engine.save({ expectedRevision: 0, config: { ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true } });

      const coreMarket = makeMorphoMarket({ source: 'onchain_rest', supplyUsd: 10 });

      // 首次 Morpho REST 成功静默建立基线，不误报既有核心测试池
      engine.beginPollBatch();
      engine.evaluateSnapshot(makeSnapshot({ now, morphoMarkets: [coreMarket] }), [coreMarket], true, now);
      engine.flushPollBatch(makeSnapshot({ now, morphoMarkets: [coreMarket] }), now);
      assert.equal(sent.length, 0);

      // 核心池总存款达到 $150,000（>= $100,000）+ Morpho REST 发现新池 -> 单拍合并为一张卡片
      now += 60_000;
      const activeCore = makeMorphoMarket({ source: 'onchain_rest', supplyUsd: 150_000, borrowUsd: 90_000, utilization: 0.6 });
      const newMarket = makeMorphoMarket({
        marketId: NEW_MARKET_ID,
        label: 'PT-stcUSD / USDT',
        isCore: false,
        loanSymbol: 'USDT',
        lltv: 0.915,
        supplyUsd: 50_000,
        oracle: NEW_ORACLE,
        source: 'rest',
      });
      const snap2 = makeSnapshot({ now, morphoMarkets: [activeCore, newMarket] });
      engine.beginPollBatch();
      engine.evaluateSnapshot(snap2, [activeCore, newMarket], true, now);
      engine.flushPollBatch(snap2, now);

      assert.equal(sent.length, 1, '同一轮多项告警合并发送 1 张卡片');
      assert.ok(sent[0]!.card);
      assert.ok(utf8ByteLength(JSON.stringify(sent[0]!.card)) <= MAX_ALERT_CARD_BYTES);
      assert.equal(ETH_ADDR_RE.test(sent[0]!.text), false, '飞书文本绝不含 42 位地址或 64 位哈希');
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(sent[0]!.card)), false, '飞书卡片绝不含 42 位地址或 64 位哈希');
      const histKinds = engine.view().history.map(h => h.kind).sort();
      assert.deepEqual(histKinds, ['morpho_liquidity_active', 'morpho_new_market']);

      // 再次评估同状态：已去重且未回落，不再重复发
      now += 60_000;
      engine.beginPollBatch();
      engine.evaluateSnapshot(snap2, [activeCore, newMarket], true, now);
      engine.flushPollBatch(snap2, now);
      assert.equal(sent.length, 1);

      // 存款回落至 $90,000（低于 $100k * (1 - 0.5%) = $99,500）-> 触发恢复通知并重武装
      now += 60_000;
      const droppedCore = { ...coreMarket, supplyUsd: 90_000 };
      const snap3 = makeSnapshot({ now, morphoMarkets: [droppedCore, newMarket] });
      engine.beginPollBatch();
      engine.evaluateSnapshot(snap3, [droppedCore, newMarket], true, now);
      engine.flushPollBatch(snap3, now);
      assert.equal(sent.length, 2);
      assert.equal(engine.view().history[0]!.severity, 'recovery');
    } finally {
      store.close();
    }
  });
});

test('createCapYtAlertEngine：链上 CreateMarket、PT 买入去重/5m 窗口、失败重试退避与 scanEpoch 淘汰', async () => {
  await withTempDir('tp-cap-yt-alert-scan-', async dir => {
    let now = Date.UTC(2026, 11, 10, 13, 0, 0);
    let allowSend = false;
    const sent: Array<{ text: string; card?: FeishuCard }> = [];
    const store = createCapYtStore({ dir });
    try {
      const engine = createCapYtAlertEngine({
        store,
        robotName: '监控机器人',
        notify: (text, card) => {
          if (!allowSend) return false;
          sent.push({ text, card });
          return true;
        },
        now: () => now,
      });

      engine.save({
        expectedRevision: 0,
        config: {
          ...DEFAULT_CAP_YT_ALERT_CONFIG,
          enabled: true,
          ptBuyTxMinPt: 250_000,
          ptBuy5mMinPt: 500_000,
          impliedApyHighPct: null,
          impliedApyLowPct: null,
          morphoSupplyMinUsd: null,
        },
      });

      // 冷启动首拍锚定区块，不补扫历史
      assert.equal(engine.nextPtScanRange(22_000_000, now), null);
      assert.equal(engine.nextMorphoCreateScanRange(22_000_000, now), null);

      // 第二拍拿到增量扫描区间（且 minScanBlock 防止 overlap 倒退到冷启动前）
      now += 30_000;
      const ptRange = engine.nextPtScanRange(22_000_003, now);
      const morphoRange = engine.nextMorphoCreateScanRange(22_000_003, now);
      assert.deepEqual(ptRange, { fromBlock: 22_000_001, toBlock: 22_000_003, epoch: 2 });
      assert.deepEqual(morphoRange, { fromBlock: 22_000_001, toBlock: 22_000_003, epoch: 2 });

      // 模拟入队失败：txHash 与新 marketId 均不提交已报集合，保留在待重试队列
      const snap = makeSnapshot({ now });
      const buyTx1 = txHashOf('aa11');
      const blockTime = now - 5_000;
      // 首轮 Morpho REST 失败。下一轮有链上建池证据的市场不能被首次成功的静默基线吞掉。
      engine.evaluateSnapshot(snap, [], false, now);
      engine.beginPollBatch();
      engine.recordPtScanResult({
        events: [
          { ...ev(buyTx1, MARKET, ROUTER, 300_000, 22_000_002, 1), blockTimestamp: blockTime },
          { ...ev(buyTx1, ROUTER, BUYER_A, 300_000, 22_000_002, 2), blockTimestamp: blockTime },
        ],
        scannedFromBlock: 22_000_001,
        scannedToBlock: 22_000_003,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, ptRange!.epoch);
      engine.recordMorphoCreateResult({
        events: [{
          blockNumber: 22_000_003,
          logIndex: 0,
          txHash: txHashOf('cc33'),
          marketId: NEW_MARKET_ID,
          loanToken: CAP_YT_CONTRACTS.usdc,
          collateralToken: CAP_YT_CONTRACTS.pt,
          oracle: NEW_ORACLE,
          irm: '0x870ac11d48b15db9a138cf899d20f13f79ba00bc',
          lltv: 0.915,
        }],
        scannedFromBlock: 22_000_001,
        scannedToBlock: 22_000_003,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, morphoRange!.epoch);
      engine.evaluateSnapshot(snap, [makeMorphoMarket({ marketId: NEW_MARKET_ID.toUpperCase(), source: 'rest', supplyUsd: 12500 })], true, now);
      engine.flushPollBatch(snap, now);
      assert.equal(engine.view().history.filter(item => item.kind === 'morpho_new_market').length, 1, '同轮链上与 Morpho REST 发现的同一池只入队一次');
      assert.equal(engine.view().history.find(item => item.kind === 'morpho_new_market')!.value, 12500);

      assert.equal(sent.length, 0);
      assert.equal(engine.view().history[0]!.delivered, 'failed');

      // 恢复通道 + 同轮发生 2 块重叠重扫（仍包含 buyTx1 与 NEW_MARKET_ID）-> 仅补发一次，不与重试队列重复入队
      allowSend = true;
      now += 10_000;
      const overlapPt = engine.nextPtScanRange(22_000_004, now);
      const overlapMorpho = engine.nextMorphoCreateScanRange(22_000_004, now);
      assert.equal(overlapPt?.fromBlock, 22_000_002);
      assert.equal(overlapMorpho?.fromBlock, 22_000_002);
      const histCountBeforeRetry = engine.view().history.length;
      engine.beginPollBatch();
      engine.recordPtScanResult({
        events: [
          { ...ev(buyTx1, MARKET, ROUTER, 300_000, 22_000_002, 1), blockTimestamp: blockTime },
          { ...ev(buyTx1, ROUTER, BUYER_A, 300_000, 22_000_002, 2), blockTimestamp: blockTime },
        ],
        scannedFromBlock: 22_000_002,
        scannedToBlock: 22_000_004,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, overlapPt!.epoch);
      engine.recordMorphoCreateResult({
        events: [{
          blockNumber: 22_000_003,
          logIndex: 0,
          txHash: txHashOf('cc33'),
          marketId: NEW_MARKET_ID,
          loanToken: CAP_YT_CONTRACTS.usdc,
          collateralToken: CAP_YT_CONTRACTS.pt,
          oracle: NEW_ORACLE,
          irm: '0x870ac11d48b15db9a138cf899d20f13f79ba00bc',
          lltv: 0.915,
        }],
        scannedFromBlock: 22_000_002,
        scannedToBlock: 22_000_004,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, overlapMorpho!.epoch);
      engine.evaluateSnapshot(snap, [], false, now);
      engine.flushPollBatch(snap, now);
      assert.equal(sent.length, 1);
      assert.equal(engine.view().history.length, histCountBeforeRetry + 2, '重叠重扫与重试队列合并，每种事件只记一次');
      assert.match(JSON.stringify(sent[0]), /CreateMarket/);
      assert.match(JSON.stringify(sent[0]), /Morpho REST/);
      assert.equal(engine.view().history[0]!.delivered, 'sent');

      // 5 分钟内再买 260,000 PT -> 累计 560,000 PT >= 500,000 PT 触发单笔 + 5m 窗口告警
      now += 30_000;
      const buyTx2 = txHashOf('bb22');
      engine.beginPollBatch();
      engine.recordPtScanResult({
        events: [
          { ...ev(buyTx2, MARKET, HELPER, 260_000, 22_000_005, 1), blockTimestamp: now },
          { ...ev(buyTx2, HELPER, MORPHO, 260_000, 22_000_005, 2), blockTimestamp: now },
        ],
        scannedFromBlock: 22_000_002,
        scannedToBlock: 22_000_005,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, ptRange!.epoch);
      engine.flushPollBatch(snap, now);
      assert.equal(sent.length, 2);
      assert.ok(sent[1]!.text.includes('5 分钟累计'));

      // 过期 epoch 响应直接丢弃，不更新游标也不触发告警
      const staleTx = txHashOf('dd44');
      engine.recordPtScanResult({
        events: [ev(staleTx, MARKET, BUYER_A, 900_000, 22_000_099, 1)],
        scannedFromBlock: 22_000_006,
        scannedToBlock: 22_000_099,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, ptRange!.epoch - 1);
      assert.equal(engine.view().scan.ptLastScannedBlock, 22_000_005);

      // 超过 5 分钟窗口后自动滚出，触发 5m 窗口恢复通知
      now += CAP_YT_PT_WINDOW_MS + 10_000;
      const unresolved = ev(txHashOf('cef1'), MARKET, BUYER_A, 101, 22_000_010);
      const report = (events: typeof unresolved[], from: number, to: number) => engine.recordPtScanResult({
        events, scannedFromBlock: from, scannedToBlock: to, truncated: false, droppedBlocks: 0, endpointLabel: 'mock-rpc',
      }, snap, now, ptRange!.epoch);
      report([unresolved], 22_000_004, 22_000_015);
      report([], 22_000_014, 22_000_016);
      assert.equal(sent.length, 2, '缺失区块时间超出重叠扫描区后仍不能误报恢复');
      assert.match(engine.view().scan.ptError ?? '', /区块时间/);
      report([{ ...unresolved, blockTimestamp: now - CAP_YT_PT_WINDOW_MS - 1 }], 22_000_010, 22_000_017);
      engine.beginPollBatch();
      engine.recordPtScanResult({
        events: [],
        scannedFromBlock: 22_000_004,
        scannedToBlock: 22_000_020,
        truncated: false,
        droppedBlocks: 0,
        endpointLabel: 'mock-rpc',
      }, snap, now, ptRange!.epoch);
      engine.flushPollBatch(snap, now);
      assert.equal(sent.length, 3);
      assert.equal(engine.view().history[0]!.severity, 'recovery');
      assert.equal(engine.view().scan.window5mBoughtPt, 0);
      const historyBefore = engine.view().history.filter(item => item.kind === 'pt_buy_window').length;
      engine.recordPtScanResult({
        events: [
          { ...ev(txHashOf('ca01'), MARKET, BUYER_A, 600_000, 22_000_021), blockTimestamp: now - 600_000 },
          ev(txHashOf('ca02'), MARKET, BUYER_A, 600_000, 22_000_022),
          { ...ev(txHashOf('ca03'), MARKET, BUYER_A, 100, 22_000_023), blockTimestamp: now - CAP_YT_PT_WINDOW_MS },
        ],
        scannedFromBlock: 22_000_021, scannedToBlock: 22_000_023, truncated: false, droppedBlocks: 0, endpointLabel: 'mock',
      }, snap, now);
      assert.equal(engine.view().scan.window5mBoughtPt, 100);
      assert.equal(engine.view().scan.window5mTxCount, 1);
      assert.match(engine.view().scan.ptError ?? '', /区块时间/);
      assert.equal(engine.view().history.filter(item => item.kind === 'pt_buy_window').length, historyBefore);
      now++;
      assert.equal(engine.view().scan.window5mBoughtPt, 0, '按区块时间越过五分钟边界');

      const secondId = '0x' + '57'.repeat(32);
      engine.beginPollBatch();
      engine.evaluateSnapshot(snap, [makeMorphoMarket({ marketId: secondId, source: 'rest', supplyUsd: 7300 })], true, now);
      engine.recordMorphoCreateResult({
        events: [{
          blockNumber: 22_000_025, logIndex: 1, txHash: txHashOf('cc44'), marketId: secondId,
          loanToken: CAP_YT_CONTRACTS.usdc, collateralToken: CAP_YT_CONTRACTS.pt, oracle: NEW_ORACLE,
          irm: '0x870ac11d48b15db9a138cf899d20f13f79ba00bc', lltv: 0.915,
        }],
        scannedFromBlock: 22_000_024, scannedToBlock: 22_000_025, truncated: false, droppedBlocks: 0, endpointLabel: 'mock',
      }, snap, now);
      engine.flushPollBatch(snap, now);
      assert.equal(engine.view().history.filter(item => item.kind === 'morpho_new_market' && item.value === 7300).length, 1);
      assert.match(JSON.stringify(sent.at(-1)), /CreateMarket/);
      assert.match(JSON.stringify(sent.at(-1)), /Morpho REST/);
    } finally {
      store.close();
    }
  });
});

function ptScanFixture(dir: string, notifyRecovery = true) {
  const start = Date.UTC(2026, 11, 10, 14);
  let now = start;
  let store = createCapYtStore({ dir });
  const createEngine = () => createCapYtAlertEngine({
    store, now: () => now, robotName: 'mock', notify: () => true,
  });
  let engine = createEngine();
  engine.save({
    expectedRevision: 0,
    config: { ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true, cooldownMinutes: 1, notifyRecovery },
  });
  assert.equal(engine.nextPtScanRange(100, now), null);
  return {
    start,
    get engine() { return engine; },
    get store() { return store; },
    reload() { engine = createEngine(); },
    restart(at: number) {
      store.close();
      now = at;
      store = createCapYtStore({ dir });
      engine = createEngine();
    },
    scan(at: number, block: number, events: PtTransferLogEvent[] = []) {
      now = at;
      const range = engine.nextPtScanRange(block, now);
      assert.ok(range);
      for (const event of events) assert.ok(event.blockNumber >= range.fromBlock && event.blockNumber <= range.toBlock);
      const snapshot = makeSnapshot({ now });
      engine.beginPollBatch();
      engine.recordPtScanResult({
        events, scannedFromBlock: range.fromBlock, scannedToBlock: range.toBlock,
        truncated: false, droppedBlocks: 0, endpointLabel: 'mock',
      }, snapshot, now, range.epoch);
      engine.flushPollBatch(snapshot, now);
      return engine.view().scan;
    },
    armed: () => store.getAlertStates()?.get('pt_buy_window')?.armed,
    alerts: () => engine.view().history.filter(row => row.kind === 'pt_buy_window').map(row => row.severity),
    txCount: () => engine.view().history.filter(row => row.kind === 'pt_buy_tx').length,
  };
}

for (const notifyRecovery of [true, false]) {
  test(`PT 五分钟窗口跨重启：大单离开重叠块后空扫不重武装，按原区块时间到期（恢复通知 ${notifyRecovery}）`, async () => {
    await withTempDir('tp-cap-yt-pt-restart-', async dir => {
      const f = ptScanFixture(dir, notifyRecovery);
      const t = f.start;
      const buy = { ...ev(txHashOf('a1'), MARKET, BUYER_A, 600_000, 101), blockTimestamp: t };
      try {
        f.scan(t + 10_000, 101, [buy]);
        assert.equal(f.armed(), false);
        assert.equal(f.scan(t + 48_000, 104, [buy]).window5mBoughtPt, 600_000);
        f.restart(t + 60_000);
        assert.equal(f.engine.view().scan.window5mBoughtPt, 600_000);
        assert.equal(f.engine.nextPtScanRange(105, t + 60_000)?.fromBlock, 103);
        const empty = f.scan(t + 60_000, 105);
        assert.equal(empty.ptOk, true);
        assert.equal(empty.window5mBoughtPt, 600_000);
        assert.equal(f.armed(), false);
        const second = { ...ev(txHashOf('a2'), MARKET, BUYER_B, 510_000, 106), blockTimestamp: t + 72_000 };
        assert.equal(f.scan(t + 75_000, 106, [second]).window5mBoughtPt, 1_110_000);
        f.restart(t + 90_000);
        assert.equal(f.scan(t + 90_000, 107, [second]).window5mTxCount, 2);
        assert.equal(f.txCount(), 2, '跨实例重叠扫描不重复单笔');
        assert.deepEqual(f.alerts(), ['warning'], '已越过冷却期，仍不重复触发');
        assert.equal(f.scan(t + CAP_YT_PT_WINDOW_MS, 125).window5mBoughtPt, 1_110_000);
        assert.equal(f.scan(t + CAP_YT_PT_WINDOW_MS + 1, 126).window5mBoughtPt, 510_000);
        const expires = second.blockTimestamp + CAP_YT_PT_WINDOW_MS;
        assert.equal(f.scan(expires, 131).window5mBoughtPt, 510_000);
        assert.equal(f.armed(), false);
        assert.equal(f.scan(expires + 1, 132).window5mBoughtPt, 0);
        assert.equal(f.armed(), true);
        f.restart(expires + 15_000);
        f.scan(expires + 15_000, 133);
        assert.deepEqual(f.alerts(), notifyRecovery ? ['recovery', 'warning'] : ['warning']);
      } finally {
        f.store.close();
      }
    });
  });
}

test('PT 启动读库失败不覆盖旧游标，重试恢复未武装状态和时间缺口', async () => {
  await withTempDir('tp-cap-yt-pt-read-', async dir => {
    const f = ptScanFixture(dir);
    const db = new DatabaseSync(join(dir, CAP_YT_DB_FILE));
    const t = f.start;
    try {
      f.scan(t + 30_000, 104, [
        { ...ev(txHashOf('d1'), MARKET, BUYER_A, 600_000, 101), blockTimestamp: t },
        ev(txHashOf('d2'), MARKET, BUYER_A, 100, 102),
      ]);
      db.exec('ALTER TABLE cap_yt_alert_state RENAME TO offline');
      f.reload();
      assert.equal(f.engine.view().scan.ptOk, false);
      assert.equal(f.engine.nextPtScanRange(105, t + 40_000), null);
      db.exec('ALTER TABLE offline RENAME TO cap_yt_alert_state');
      assert.equal(f.engine.nextPtScanRange(106, t + 60_000)?.fromBlock, 103);
      assert.equal(f.scan(t + 60_000, 106).window5mBoughtPt, 600_000);
      assert.equal(f.scan(t + 310_000, 125).ptOk, false);
      assert.equal(f.armed(), false);
      assert.equal(f.scan(t + 330_001, 128).ptOk, true);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      db.close();
      f.store.close();
    }
  });
});

test('PT 读库恢复与链头失败同轮发生时保留扫描错误', () => {
  const store = createCapYtStore();
  try {
    store.saveAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true }, 0, 1000);
    let unavailable = true;
    const engine = createCapYtAlertEngine({
      store: { ...store, getAlertStates: () => unavailable ? null : store.getAlertStates() },
      now: () => 1000,
    });
    unavailable = false;
    engine.recordPtScanFailure('链头不可用', 3000);
    engine.evaluateSnapshot(makeSnapshot({ now: 3000 }), [], false, 3000);
    assert.equal(engine.view().scan.ptOk, false);
    assert.equal(engine.view().scan.ptError, '链头不可用');
    assert.equal(engine.nextPtScanRange(100, 4000), null);
    assert.equal(engine.view().scan.ptOk, true);
  } finally {
    store.close();
  }
});

test('PT 关闭再启用不以空基线解除旧告警', async () => {
  await withTempDir('tp-cap-yt-pt-enable-', async dir => {
    const f = ptScanFixture(dir);
    const t = f.start;
    try {
      f.scan(t + 30_000, 104, [{ ...ev(txHashOf('d3'), MARKET, BUYER_A, 600_000, 101), blockTimestamp: t }]);
      for (const enabled of [false, true]) {
        const { revision, config } = f.engine.view();
        f.engine.save({ expectedRevision: revision, config: { ...config, enabled } });
      }
      f.restart(t + 50_000);
      assert.equal(f.engine.nextPtScanRange(105, t + 50_000), null);
      assert.equal(f.scan(t + 65_000, 106).ptOk, false);
      assert.equal(f.armed(), false);
      assert.deepEqual(f.alerts(), ['warning']);
      assert.equal(f.scan(t + 350_001, 130).ptOk, true);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      f.store.close();
    }
  });
});

test('PT 末块 201 笔达标买入跨实例重扫不重复单笔', async () => {
  await withTempDir('tp-cap-yt-pt-many-', async dir => {
    const f = ptScanFixture(dir);
    const t = f.start;
    try {
      const buys = Array.from({ length: 201 }, (_, i) => ({
        ...ev(txHashOf(i.toString(16).padStart(4, '0')), MARKET, BUYER_A, 260_000, 101, i), blockTimestamp: t,
      }));
      assert.equal(f.scan(t + 10_000, 101, buys).window5mTxCount, 201);
      const lastId = f.engine.view().history[0]!.id;
      f.restart(t + 20_000);
      assert.equal(f.scan(t + 30_000, 102, buys).window5mTxCount, 201);
      assert.equal(f.engine.view().history[0]!.id, lastId);
    } finally {
      f.store.close();
    }
  });
});

test('PT 缺时间仍可按已知下限触发，跨重启空扫不恢复，补齐后沿用区块时间且不重复单笔', async () => {
  await withTempDir('tp-cap-yt-pt-unknown-', async dir => {
    const f = ptScanFixture(dir);
    const t = f.start;
    const missing = ev(txHashOf('b1'), MARKET, BUYER_A, 600_000, 102);
    try {
      f.scan(t + 30_000, 102, [
        { ...ev(txHashOf('b2'), MARKET, BUYER_B, 600_000, 101), blockTimestamp: t }, missing,
      ]);
      assert.deepEqual(f.alerts(), ['warning']);
      f.restart(t + CAP_YT_PT_WINDOW_MS + 1);
      assert.equal(f.engine.summary().scanOk, false);
      assert.match(f.scan(t + CAP_YT_PT_WINDOW_MS + 2, 103).ptError ?? '', /区块时间/);
      assert.equal(f.armed(), false);
      const filled = f.scan(t + CAP_YT_PT_WINDOW_MS + 3, 104, [{ ...missing, blockTimestamp: t + 12_000 }]);
      assert.equal(filled.ptOk, true);
      assert.equal(filled.window5mBoughtPt, 600_000);
      assert.equal(f.txCount(), 2);
      f.restart(t + CAP_YT_PT_WINDOW_MS + 12_001);
      f.scan(t + CAP_YT_PT_WINDOW_MS + 12_001, 105);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      f.store.close();
    }
  });
});

test('PT 缺时间超过逐笔上限时保留溢出缺口，重启不提前清除或延长缺口', async () => {
  await withTempDir('tp-cap-yt-pt-overflow-', async dir => {
    const f = ptScanFixture(dir);
    const t = f.start;
    const unknown = Array.from({ length: 51 }, (_, i) =>
      ev(txHashOf(i.toString(16).padStart(4, '0')), MARKET, BUYER_B, 100, 102, i));
    try {
      f.scan(t + 10_000, 101, [{ ...ev(txHashOf('c1'), MARKET, BUYER_A, 600_000, 101), blockTimestamp: t }]);
      f.scan(t + 30_000, 102, unknown);
      f.restart(t + 40_000);
      const repaired = unknown.map(e => ({ ...e, blockTimestamp: t + 20_000 }));
      assert.equal(f.scan(t + 40_000, 103, repaired).ptOk, false);
      const expires = t + 30_000 + CAP_YT_PT_WINDOW_MS;
      f.restart(expires);
      assert.equal(f.scan(expires, 128).ptOk, false);
      assert.equal(f.armed(), false);
      assert.equal(f.scan(expires + 1, 129).ptOk, true);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      f.store.close();
    }
  });
});

test('PT 旧版游标和损坏窗口不能用空扫恢复，写入失败后从原游标重扫', async () => {
  await withTempDir('tp-cap-yt-pt-legacy-', async dir => {
    const f = ptScanFixture(dir);
    const t = f.start;
    const db = new DatabaseSync(join(dir, CAP_YT_DB_FILE));
    try {
      f.scan(t + 10_000, 104, [{ ...ev(txHashOf('c2'), MARKET, BUYER_A, 600_000, 101), blockTimestamp: t }]);
      const row = f.store.getAlertStates()?.get('meta:pt_scan_cursor')!;
      const legacy = { lastBlock: 104, minScanBlock: 101, reportedTxs: [txHashOf('c2')] };
      for (const meta of [JSON.stringify(legacy), JSON.stringify({ ...JSON.parse(row.meta!), windowEntries: [{ boughtPt: 1 }] }), '{']) {
        assert.equal(f.store.upsertAlertState({ ...row, meta }), true);
        f.restart(t + 60_000);
        assert.equal(f.engine.view().scan.ptOk, false);
        assert.equal(f.engine.view().scan.ptLastScannedBlock, 104);
        assert.equal(f.scan(t + 61_000, 105).ptOk, false);
        assert.equal(f.armed(), false);
      }
      f.restart(t + 70_000);
      assert.equal(f.scan(t + 70_000, 106).ptOk, false);
      db.exec(`CREATE TRIGGER fail_cursor BEFORE UPDATE ON cap_yt_alert_state
        WHEN NEW.rule_key = 'meta:pt_scan_cursor' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      const failed = f.scan(t + 400_000, 130);
      assert.equal(failed.ptOk, false);
      assert.match(failed.ptError ?? '', /保存|写入/);
      assert.equal(failed.ptLastScannedBlock, 106);
      assert.equal(f.armed(), false);
      assert.deepEqual(f.alerts(), ['warning']);
      assert.equal(f.engine.nextPtScanRange(131, t + 410_000)?.fromBlock, 105);
      db.exec('DROP TRIGGER fail_cursor');
      f.restart(t + 410_000);
      assert.equal(f.engine.view().scan.ptOk, false, '补扫前不能据旧游标断言完整');
      assert.equal(f.engine.nextPtScanRange(131, t + 410_000)?.fromBlock, 105);
      assert.equal(f.scan(t + 410_000, 131).ptOk, true);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      db.close();
      f.store.close();
    }
  });
});

test('PT 窗口告警写入失败后补存，不重复提醒，恢复写失败时不提前通知', async () => {
  await withTempDir('tp-cap-yt-pt-rule-', async dir => {
    const f = ptScanFixture(dir);
    const db = new DatabaseSync(join(dir, CAP_YT_DB_FILE));
    const t = f.start;
    try {
      const failRule = () => db.exec(`CREATE TRIGGER fail_rule BEFORE INSERT ON cap_yt_alert_state
        WHEN NEW.rule_key = 'pt_buy_window' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
      failRule();
      const buy = { ...ev(txHashOf('e1'), MARKET, BUYER_B, 600_000, 101), blockTimestamp: t };
      assert.equal(f.scan(t + 10_000, 101, [buy]).ptOk, false);
      assert.deepEqual(f.alerts(), ['warning']);
      assert.equal(f.armed(), undefined);
      const retry = f.scan(t + 20_000, 102, [buy]);
      assert.equal(retry.ptOk, false);
      assert.equal(retry.ptLastScannedBlock, 101);
      db.exec('DROP TRIGGER fail_rule');
      assert.equal(f.scan(t + 25_000, 102, [buy]).ptOk, true);
      assert.equal(f.armed(), false);
      assert.equal(f.txCount(), 1);
      failRule();
      assert.equal(f.scan(t + CAP_YT_PT_WINDOW_MS + 1, 126).ptOk, false);
      assert.equal(f.armed(), false);
      assert.deepEqual(f.alerts(), ['warning']);
      db.exec('DROP TRIGGER fail_rule');
      f.restart(t + 320_000);
      f.scan(t + 320_000, 127);
      assert.equal(f.armed(), true);
      assert.deepEqual(f.alerts(), ['recovery', 'warning']);
    } finally {
      db.close();
      f.store.close();
    }
  });
});

test('createCapYtAlertEngine：APY 上下限、Pendle 断源拦截、冷却与测试通知 60 秒限频', async () => {
  await withTempDir('tp-cap-yt-alert-apy-', async dir => {
    let now = Date.UTC(2026, 11, 10, 14, 0, 0);
    const sent: string[] = [];
    let testFail = false;
    const store = createCapYtStore({ dir });
    try {
      const engine = createCapYtAlertEngine({
        store,
        robotName: '监控机器人',
        notify: text => { sent.push(text); return true; },
        sendTest: async (text, card) => {
          if (testFail) throw new Error('network error');
          assert.equal(ETH_ADDR_RE.test(text), false);
          assert.equal(ETH_ADDR_RE.test(JSON.stringify(card)), false);
          sent.push(text);
        },
        now: () => now,
      });

      const cfg: CapYtAlertConfig = {
        ...DEFAULT_CAP_YT_ALERT_CONFIG,
        enabled: true,
        morphoNewMarketEnabled: false,
        morphoSupplyMinUsd: null,
        ptBuyTxMinPt: null,
        ptBuy5mMinPt: null,
        impliedApyHighPct: 16,
        impliedApyLowPct: 9.5,
        underlyingApyHighPct: 10,
        underlyingApyLowPct: 3,
        cooldownMinutes: 30,
        hysteresisPct: 0.5,
        notifyRecovery: true,
      };
      engine.save({ expectedRevision: 0, config: cfg });

      // Pendle 源异常时不评估 APY，避免旧数据误报
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.2, pendleOk: false }), [], false, now);
      assert.equal(sent.length, 0);

      // Implied APY 16.5% >= 16% -> 触发上限告警
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.165, underlyingApy: 0.05 }), [], false, now);
      assert.equal(sent.length, 1);
      assert.equal(engine.view().history[0]!.kind, 'implied_apy_high');

      // 回落到 15.8%（未低于 16 - 0.5 = 15.5%）-> 不重武装不恢复
      now += 60_000;
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.158, underlyingApy: 0.05 }), [], false, now);
      assert.equal(sent.length, 1);

      // 回落到 15.2%（<= 15.5%）-> 恢复并重武装
      now += 60_000;
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.152, underlyingApy: 0.05 }), [], false, now);
      assert.equal(sent.length, 2);
      assert.equal(engine.view().history[0]!.severity, 'recovery');

      // 冷却期内（< 30m）再次突破 16.5% -> 冷却抑制
      now += 5 * 60_000;
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.165, underlyingApy: 0.05 }), [], false, now);
      assert.equal(sent.length, 2);

      // Underlying APY 2.5% <= 3% -> 触发下限告警
      engine.evaluateSnapshot(makeSnapshot({ now, impliedApy: 0.12, underlyingApy: 0.025 }), [], false, now);
      assert.equal(sent.length, 3);
      assert.equal(engine.view().history[0]!.kind, 'underlying_apy_low');

      // 测试通知成功 + 60 秒冷却 + 失败不占位冷却
      const testRes = await engine.testAlert(makeSnapshot({ now }));
      assert.equal(testRes.ok, true);
      assert.equal(testRes.robot, '监控机器人');
      await assert.rejects(() => engine.testAlert(makeSnapshot({ now })), /冷却中/);

      now += CAP_YT_ALERT_TEST_COOLDOWN_MS + 1_000;
      testFail = true;
      await assert.rejects(() => engine.testAlert(makeSnapshot({ now })), /发送失败/);
      testFail = false;
      const testRes2 = await engine.testAlert(makeSnapshot({ now }));
      assert.equal(testRes2.ok, true);
    } finally {
      store.close();
    }
  });
});

test('createCapYtStore 告警表重启持久化、409 乐观锁与降级 503', async () => {
  await withTempDir('tp-cap-yt-alert-store-', async dir => {
    const store1 = createCapYtStore({ dir });
    try {
      const initial = store1.getAlertConfig();
      assert.equal(initial.revision, 0);
      assert.equal(initial.config.enabled, false);

      const saved = store1.saveAlertConfig({ ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true, impliedApyHighPct: 18 }, 0, 1_000);
      assert.equal(saved.revision, 1);
      assert.throws(() => store1.saveAlertConfig(DEFAULT_CAP_YT_ALERT_CONFIG, 0, 2_000), /已在别处修改/);

      store1.upsertAlertState({ ruleKey: 'implied_apy_high', armed: false, lastTriggeredAt: 1_000, lastValue: 18.5, meta: null, updatedAt: 1_000 });
      store1.appendAlertHistory({ at: 1_000, kind: 'implied_apy_high', severity: 'warning', message: 'test', value: 18.5, threshold: 18, delivered: 'sent' }, 100);
    } finally {
      store1.close();
    }

    // 重开 SQLite 验证完全持久化
    const store2 = createCapYtStore({ dir });
    try {
      const reloaded = store2.getAlertConfig();
      assert.equal(reloaded.revision, 1);
      assert.equal(reloaded.config.enabled, true);
      assert.equal(reloaded.config.impliedApyHighPct, 18);
      assert.equal(store2.getAlertStates()?.get('implied_apy_high')?.armed, false);
      assert.equal(store2.listAlertHistory(10).length, 1);
    } finally {
      store2.close();
    }
    await new Promise(resolve => setTimeout(resolve, 30));
  });

  // 降级内存存储拒绝写配置（503）
  const degradedStore: CapYtAlertPersistence = {
    isAvailable: () => false,
    storageError: () => 'db unavailable',
    getAlertConfig: () => ({ revision: 0, config: { ...DEFAULT_CAP_YT_ALERT_CONFIG }, updatedAt: 0 }),
    saveAlertConfig: () => { throw new Error('should not call'); },
    getAlertStates: () => new Map(),
    upsertAlertState: () => false,
    appendAlertHistory: () => null,
    listAlertHistory: () => [],
  };
  const degradedEngine = createCapYtAlertEngine({ store: degradedStore });
  assert.throws(
    () => degradedEngine.save({ expectedRevision: 0, config: { ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true } }),
    err => (err as { status?: number }).status === 503,
  );
  await assert.rejects(
    () => degradedEngine.testAlert(null),
    err => (err as { status?: number }).status === 400,
  );
});

test('capYtHttp 告警三路由端到端：只读令牌 403、会话读写、409 冲突与零地址泄露', async () => {
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/alerts')), false);
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/alerts/config')), false);
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/alerts/test')), false);

  await withTempDir('tp-cap-yt-alert-http-', async dir => {
    const h = createHarness();
    bindAccounts(h.ex);
    const now = Date.UTC(2026, 11, 10, 15, 0, 0);
    const sentTests: string[] = [];
    const feed = createCapYtFeed({
      dir,
      now: () => now,
      alertRobotName: '飞书监控',
      alertNotify: () => true,
      alertSendTest: async text => { sentTests.push(text); },
      clients: {
        async fetchOnchainYt() {
          return {
            endpointLabel: 'mock',
            totalSupply: 18_860_000,
            balances: new Map(),
            blockNumber: 22_000_010,
            blockTimestamp: now,
            morphoCore: makeMorphoMarket({ source: 'onchain', supplyApy: null, borrowApy: null }),
          };
        },
        async fetchCapCampaign() { return { asOf: new Date(now).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 18_750_000, holders: 65, cumulativeCapAllocated: 1_930_000 }; },
        async fetchCapAccount() { return { asOf: new Date(now).toISOString(), ytBalance: 0, ytTotal: 18_750_000, allocatedShare: 0, cumulativeCapAllocated: 0 }; },
        async fetchCapTimeseries() { return []; },
        async fetchPendleMarket() { return { ytPriceUsd: 0.031, ptPriceUsd: 0.969, syPriceUsd: 1.09, impliedApy: 0.125, underlyingApy: 0.053, liquidityUsd: 650_000, volume24hUsd: 4_000_000, totalTvlUsd: 18_800_000 }; },
        async fetchCapPriceAndFunding() { return { capPriceUsd: 0.098, capPriceSource: 'Binance', funding: [], errors: [] }; },
        async fetchMorphoMarkets() {
          return {
            ok: true,
            discoveryComplete: true,
            markets: [makeMorphoMarket({ source: 'onchain_rest' })],
            detail: 'mock',
            error: null,
          };
        },
      },
      readEvmWallets: async () => ({ imported: true, wallets: [] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(now).toISOString(), exchanges: [] }),
    });
    await feed.refreshNow();

    const tokens = createReadTokens({ dir, now: () => now, log: () => {} });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: 'cap-yt-alert-token',
      session: 'cap-yt-alert-session',
      readTokens: tokens,
      moduleHttp: registerModuleHttp([capYtHttp({
        view: opts => feed.view(opts),
        history: (range, sig) => feed.history(range, sig),
        refresh: sig => feed.refreshNow(sig),
        saveCostBasis: feed.saveCostBasis,
        saveManualHedge: input => feed.saveManualHedge(input),
        deleteManualHedge: id => feed.deleteManualHedge(id),
        alertsView: () => feed.alertsView(),
        saveAlerts: body => feed.saveAlerts(body),
        testAlert: () => feed.testAlert(),
      })]),
    });
    const { base } = await listenServer(server);
    try {
      const cookie = await loginCookie(base, 'cap-yt-alert-token');
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      // 未登录 401
      assert.equal((await fetch(base + '/api/cap-yt/alerts')).status, 401);

      // 只读令牌 403
      const genRes = await fetch(base + '/api/read-token/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'mcp', scopes: [...READ_SCOPES] }),
      });
      const { token: readTok } = await genRes.json() as { token: string };
      for (const [method, path, body] of [
        ['GET', '/api/cap-yt/alerts', undefined],
        ['POST', '/api/cap-yt/alerts/config', { expectedRevision: 0, config: DEFAULT_CAP_YT_ALERT_CONFIG }],
        ['POST', '/api/cap-yt/alerts/test', {}],
      ] as const) {
        const res = await fetch(base + path, {
          method,
          headers: { authorization: `Bearer ${readTok}`, ...(body ? { 'content-type': 'application/json', 'x-pa-executor': '1' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 403, `${method} ${path} 应拒绝只读令牌`);
      }

      // 网页会话读取快照与告警视图：零 42 位地址/64 位哈希泄露（除 contracts 外）
      const snap = await (await fetch(base + '/api/cap-yt', { headers: { cookie } })).json() as Record<string, unknown>;
      assert.equal(ETH_ADDR_RE.test(JSON.stringify({ ...snap, contracts: null })), false);

      const alertsGet = await fetch(base + '/api/cap-yt/alerts', { headers: { cookie } });
      assert.equal(alertsGet.status, 200);
      const alertsView = await alertsGet.json() as { revision: number; config: CapYtAlertConfig };
      assert.equal(alertsView.revision, 0);
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(alertsView)), false);

      // 会话保存成功 + 旧 revision 409 冲突
      const saveOk = await fetch(base + '/api/cap-yt/alerts/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedRevision: 0, config: { ...DEFAULT_CAP_YT_ALERT_CONFIG, enabled: true, impliedApyHighPct: 17.5 } }),
      });
      assert.equal(saveOk.status, 200);
      const savedView = await saveOk.json() as { revision: number; config: CapYtAlertConfig };
      assert.equal(savedView.revision, 1);
      assert.equal(savedView.config.enabled, true);

      const saveConflict = await fetch(base + '/api/cap-yt/alerts/config', {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedRevision: 0, config: DEFAULT_CAP_YT_ALERT_CONFIG }),
      });
      assert.equal(saveConflict.status, 409);

      // 测试通知成功
      const testRes = await fetch(base + '/api/cap-yt/alerts/test', { method: 'POST', headers, body: '{}' });
      assert.equal(testRes.status, 200);
      assert.equal(sentTests.length, 1);
    } finally {
      await closeServer(server);
      feed.close();
      h.dispose();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  });
});

function abiWordUint(n: bigint): string {
  return n.toString(16).padStart(64, '0');
}

function abiWordAddr(addr: string): string {
  return addr.replace(/^0x/i, '').toLowerCase().padStart(64, '0');
}

function encodeAggregate3Return(items: Array<{ success: boolean; dataHex: string }>): string {
  const n = items.length;
  const heads: string[] = [];
  const tails: string[] = [];
  let tailByteOffset = n * 32;
  for (const item of items) {
    heads.push(abiWordUint(BigInt(tailByteOffset)));
    const rawHex = item.dataHex.replace(/^0x/i, '');
    const byteLen = rawHex.length / 2;
    const paddedBytes = Math.ceil(byteLen / 32) * 32;
    const paddedHex = rawHex.padEnd(paddedBytes * 2, '0');
    const structHex = abiWordUint(item.success ? 1n : 0n)
      + abiWordUint(64n)
      + abiWordUint(BigInt(byteLen))
      + paddedHex;
    tails.push(structHex);
    tailByteOffset += structHex.length / 2;
  }
  return '0x' + abiWordUint(32n) + abiWordUint(BigInt(n)) + heads.join('') + tails.join('');
}

test('首节点只读到普通余额时继续找同块余额，次节点不可用或落后则保留原余额且不借用哈希', async () => {
  let mode = 'ok';
  const clients = createCapYtClients({
    rpcUrls: ['https://first.invalid', 'https://second.invalid'],
    now: () => (1_796_918_400 + 100 * 12 + 5) * 1000,
    fetchImpl: async (url, init) => {
      const first = url.includes('first');
      const { method, params } = JSON.parse(String(init.body));
      const height = first ? (mode === 'stale' ? 80 : mode === 'beforeEpoch' ? 99 : 100)
        : mode === 'behind' ? 99 : mode === 'future' ? 101 : 100;
      const time = 1_796_918_400 + height * 12;
      const hash = first ? txHashOf('1111') : txHashOf('2222');
      const reply = (result: unknown) => Response.json({ id: 1, jsonrpc: '2.0', result });
      if (method === 'eth_getBlockByNumber') {
        const reorg = first && mode === 'reorg' && params[0] !== 'latest';
        return reply({ number: '0x' + height.toString(16), timestamp: '0x' + time.toString(16), hash: reorg ? txHashOf('3333') : hash });
      }
      const unsupported = first ? !['partialAnchor', 'reorg', 'stale', 'beforeEpoch'].includes(mode) : ['unsupported', 'partialPlain', 'reorg'].includes(mode);
      if (typeof params[1] === 'object' && unsupported) {
        return Response.json({ id: 1, jsonrpc: '2.0', error: { code: -32602 } });
      }
      assert.deepEqual(params[1], unsupported ? 'latest' : { blockHash: hash, requireCanonical: true });
      const missing = first ? mode === 'partialPlain' || mode === 'partialAnchor' : mode === 'partial';
      const data = [100n * 10n ** 18n, BigInt(height), BigInt(time), 0n, 0n, (first ? 1n : 2n) * 10n ** 18n, ...Array<bigint>(22).fill(0n)];
      return reply(encodeAggregate3Return(data.map((v, i) => ({
        success: i !== 3 && i !== 4 && !(i === 5 && missing), dataHex: '0x' + abiWordUint(v),
      }))));
    },
  });
  for (mode of ['ok', 'partialAnchor', 'partialPlain']) {
    const found = await clients.fetchOnchainYt([BUYER_A]);
    assert.equal(found.endpointLabel, 'second.invalid', mode);
    assert.equal(found.balances.get(BUYER_A), 2);
    assert.equal(found.blockHash, mode === 'partialPlain' ? null : txHashOf('2222'));
  }
  for (mode of ['stale', 'beforeEpoch']) {
    const epoch = mode === 'beforeEpoch' ? (1_796_918_400 + 100 * 12) * 1000 : 0;
    const found = await clients.fetchOnchainYt([BUYER_A], undefined, Promise.resolve(epoch));
    assert.equal(found.endpointLabel, 'second.invalid', mode);
    assert.equal(found.blockHash, txHashOf('2222'));
  }
  for (mode of ['unsupported', 'behind', 'partial', 'future']) {
    const fallback = await clients.fetchOnchainYt([BUYER_A]);
    assert.equal(fallback.endpointLabel, 'first.invalid');
    assert.equal(fallback.balances.get(BUYER_A), 1);
    assert.equal(fallback.blockHash, null);
  }
  mode = 'reorg';
  const switched = await clients.fetchOnchainYt([BUYER_A]);
  assert.equal(switched.endpointLabel, 'second.invalid');
  assert.equal(switched.balances.get(BUYER_A), 2);
  assert.equal(switched.blockHash, null);
});

test('createCapYtClients：Multicall3 解码（含链上 IRM）、Morpho REST 正常/429 降级与 eth_getLogs 截断/ABI 解码', async () => {
  let now = Date.UTC(2026, 11, 10, 16, 0, 0);
  let restMode: 'ok' | '429' = 'ok';
  let irmOk = true;
  const USDT_ADDR = '0xdac17f958d2ee523a2206206994597c13d831ec7';
  const coreIdLower = CAP_YT_MORPHO_CORE_MARKET.marketId.toLowerCase();
  const logChunks: Array<{ from: string; to: string; topic0: string }> = [];
  let forkBalance = false;
  let unsupportedHash = false;
  let balanceTag: unknown;

  const clients = createCapYtClients({
    rpcUrls: ['https://rpc.example.invalid'],
    now: () => now,
    fetchImpl: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith(CAP_YT_URLS.morphoRestBaseUrl)) {
        if (restMode === '429') {
          return new Response('rate limited', { status: 429 });
        }
        const u = new URL(urlStr);
        if (u.pathname === '/v0/blue/markets') {
          const coreItem = {
            chain_id: 1,
            market_id: coreIdLower,
            loan_token: CAP_YT_CONTRACTS.usdc,
            collateral_token: CAP_YT_CONTRACTS.pt,
            oracle_address: CAP_YT_CONTRACTS.morphoPtUsdcOracle,
            irm_address: CAP_YT_MORPHO_CORE_MARKET.irm,
            lltv_wad: '860000000000000000',
          };
          const extraItem = {
            chain_id: 1,
            market_id: NEW_MARKET_ID,
            loan_token: USDT_ADDR,
            collateral_token: CAP_YT_CONTRACTS.pt,
            oracle_address: NEW_ORACLE,
            irm_address: CAP_YT_MORPHO_CORE_MARKET.irm,
            lltv_wad: '915000000000000000',
          };
          const data = u.searchParams.get('listed') === 'true' ? [coreItem] : [coreItem, extraItem];
          return new Response(JSON.stringify({ data, cursor: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (u.pathname === `/v0/blue/markets/1:${coreIdLower}/state`) {
          return new Response(JSON.stringify({
            data: {
              chain_id: 1,
              market_id: coreIdLower,
              last_accrual_timestamp: Math.floor(now / 1000),
              total_supply_assets: '150000000000',
              total_supply_shares: '150000000000',
              total_borrow_assets: '60000000000',
              total_borrow_shares: '60000000000',
              fee_wad: '0',
              rate_at_target_per_second_wad: '2000000000',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.pathname === `/v0/blue/markets/1:${NEW_MARKET_ID}/state`) {
          return new Response(JSON.stringify({
            data: {
              chain_id: 1,
              market_id: NEW_MARKET_ID,
              last_accrual_timestamp: Math.floor(now / 1000),
              total_supply_assets: '20000000000',
              total_supply_shares: '20000000000',
              total_borrow_assets: '0',
              total_borrow_shares: '0',
              fee_wad: '0',
              rate_at_target_per_second_wad: '0',
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.pathname === `/v0/tokens/1:${USDT_ADDR}`) {
          return new Response(JSON.stringify({
            data: { chain_id: 1, address: USDT_ADDR, symbol: 'USDT', decimals: 6 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (u.pathname === `/v0/tokens/1:${USDT_ADDR}/price` || u.pathname === `/v0/tokens/1:${CAP_YT_CONTRACTS.usdc.toLowerCase()}/price`) {
          return new Response(JSON.stringify({
            data: { chain_id: 1, price: 1 },
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected Morpho REST path: ${u.pathname}`);
      }

      const rpcBody = JSON.parse(String(init?.body ?? '{}')) as { method: string; params: unknown[] };
      if (rpcBody.method === 'eth_getBlockByNumber' && ['latest', '0x' + (22_000_500).toString(16)].includes(String(rpcBody.params[0]))) {
        const latest = rpcBody.params[0] === 'latest';
        return Response.json({ id: 1, jsonrpc: '2.0', result: {
          number: '0x' + (22_000_500).toString(16), timestamp: '0x' + (1_796_918_400).toString(16),
          hash: txHashOf(!latest && forkBalance ? '5555' : '4444'),
        } });
      }
      if (rpcBody.method === 'eth_call') {
        balanceTag = rpcBody.params[1];
        if (unsupportedHash && typeof balanceTag === 'object') {
          return Response.json({ id: 1, jsonrpc: '2.0', error: { code: -32602, message: 'unsupported block tag' } });
        }
        // 负载均衡切至同高同时间的另一分支，只有按哈希的调用能取到 A 的余额。
        const balance = typeof balanceTag === 'object' ? 500_000n : 0n;
        const morphoTuple = [
          abiWordUint(250_000_000_000n), // totalSupplyAssets = 250,000 USDC
          abiWordUint(250_000_000_000n), // totalSupplyShares
          abiWordUint(100_000_000_000n), // totalBorrowAssets = 100,000 USDC
          abiWordUint(100_000_000_000n), // totalBorrowShares
          abiWordUint(BigInt(Math.floor(now / 1000))),
          abiWordUint(0n),
        ].join('');
        const encoded = encodeAggregate3Return([
          { success: true, dataHex: '0x' + abiWordUint(18_860_000n * 10n ** 18n) }, // totalSupply
          { success: true, dataHex: '0x' + abiWordUint(22_000_500n) }, // blockNumber
          { success: true, dataHex: '0x' + abiWordUint(1_796_918_400n) }, // blockTimestamp
          { success: true, dataHex: '0x' + morphoTuple }, // MorphoBlue.market(coreId)
          irmOk
            ? { success: true, dataHex: '0x' + abiWordUint(2_536_783_358n) } // AdaptiveCurveIrm.rateAtTarget(coreId)
            : { success: false, dataHex: '0x' },
          { success: true, dataHex: '0x' + abiWordUint(balance * 10n ** 18n) }, // balanceOf(BUYER_A)
          ...Array.from({ length: 22 }, () => ({ success: true, dataHex: '0x' + abiWordUint(0n) })), // 11 dump wallets × (CAP + ETH)
        ]);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: encoded }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (rpcBody.method === 'eth_getBlockByNumber') {
        assert.equal(rpcBody.params[0], '0x' + (22_000_499).toString(16));
        return Response.json({ id: 22_000_499, result: { number: rpcBody.params[0], timestamp: '0x' + (now / 1000 - 600).toString(16) } });
      }
      if (rpcBody.method === 'eth_getLogs') {
        const filter = rpcBody.params[0] as { fromBlock: string; toBlock: string; topics: string[] };
        const topic0 = filter.topics[0]!;
        logChunks.push({ from: filter.fromBlock, to: filter.toBlock, topic0 });
        if (topic0 === ERC20_TRANSFER_TOPIC && filter.toBlock === '0x' + (22_000_500).toString(16)) {
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: [{
              address: CAP_YT_CONTRACTS.pt,
              blockNumber: '0x' + (22_000_499).toString(16),
              logIndex: '0x1',
              transactionHash: txHashOf('abcd'),
              topics: [
                ERC20_TRANSFER_TOPIC,
                '0x' + abiWordAddr(MARKET),
                '0x' + abiWordAddr(BUYER_A),
              ],
              data: '0x' + abiWordUint(320_000n * 10n ** 18n),
            }],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (topic0 === MORPHO_CREATE_MARKET_TOPIC) {
          const makeCreateData = (loan: string, col: string, oracle: string, lltvWad: bigint) => '0x'
            + abiWordAddr(loan)
            + abiWordAddr(col)
            + abiWordAddr(oracle)
            + abiWordAddr('0x870ac11d48b15db9a138cf899d20f13f79ba00bc')
            + abiWordUint(lltvWad);
          return new Response(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: [
              // 非 PT-stcUSD 抵押市场（应被过滤）
              {
                address: CAP_YT_CONTRACTS.morphoBlue,
                blockNumber: filter.fromBlock,
                logIndex: '0x0',
                transactionHash: txHashOf('0001'),
                topics: [MORPHO_CREATE_MARKET_TOPIC, txHashOf('9999')],
                data: makeCreateData(CAP_YT_CONTRACTS.usdc, BUYER_B, NEW_ORACLE, 860_000_000_000_000_000n),
              },
              // PT-stcUSD 新市场（应被解码）
              {
                address: CAP_YT_CONTRACTS.morphoBlue,
                blockNumber: filter.fromBlock,
                logIndex: '0x1',
                transactionHash: txHashOf('0002'),
                topics: [MORPHO_CREATE_MARKET_TOPIC, NEW_MARKET_ID],
                data: makeCreateData(CAP_YT_CONTRACTS.usdc, CAP_YT_CONTRACTS.pt, NEW_ORACLE, 915_000_000_000_000_000n),
              },
            ],
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      throw new Error(`unexpected request: ${urlStr}`);
    },
  });

  // 1. Multicall3 一次解码 totalSupply + blockNumber + blockTimestamp + morphoCore + rateAtTarget + balanceOf
  const onchain = await clients.fetchOnchainYt([BUYER_A]);
  assert.deepEqual(balanceTag, { blockHash: txHashOf('4444'), requireCanonical: true });
  assert.equal(onchain.blockHash, txHashOf('4444'));
  assert.equal(onchain.totalSupply, 18_860_000);
  assert.equal(onchain.blockNumber, 22_000_500);
  assert.equal(onchain.blockTimestamp, 1_796_918_400_000);
  assert.equal(onchain.balances.get(BUYER_A), 500_000);
  assert.ok(onchain.morphoCore);
  assert.equal(onchain.morphoCore!.supplyUsd, 250_000);
  assert.equal(onchain.morphoCore!.borrowUsd, 100_000);
  assert.equal(onchain.morphoCore!.utilization, 0.4);
  assert.ok((onchain.morphoCore!.borrowApy ?? 0) > 0, '链上 rateAtTarget 应算得有效借款 APY');
  assert.ok((onchain.morphoCore!.supplyApy ?? 0) > 0, '链上 rateAtTarget 应算得有效存款 APY');

  // 1b. 若 slot[4] rateAtTarget 失败，balances 与 morphoCore 余额仍正常解码，APY 优雅退回 null
  irmOk = false;
  const onchainNoIrm = await clients.fetchOnchainYt([BUYER_A]);
  assert.equal(onchainNoIrm.blockHash, txHashOf('4444'));
  assert.equal(onchainNoIrm.balances.get(BUYER_A), 500_000);
  assert.equal(onchainNoIrm.morphoCore!.supplyUsd, 250_000);
  assert.equal(onchainNoIrm.morphoCore!.borrowApy, null);
  assert.equal(onchainNoIrm.morphoCore!.supplyApy, null);
  irmOk = true;
  forkBalance = true;
  await assert.rejects(clients.fetchOnchainYt([BUYER_A]), /余额区块复核失败/, '同高同时间换块时，不把已失效的余额当成普通余额');
  forkBalance = false;
  unsupportedHash = true;
  const fallback = await clients.fetchOnchainYt([BUYER_A]);
  assert.equal(balanceTag, 'latest');
  assert.equal(fallback.balances.get(BUYER_A), 0);
  assert.equal(fallback.blockHash, null, '不支持 EIP-1898 的回退余额不能挂上已核实的哈希');

  // 2. Morpho REST 正常合并链上核心池实时数据 + 发现额外市场（链上 IRM 优先，缺失时由 REST 回填）
  const morphoOk = await clients.fetchMorphoMarkets!(onchain.morphoCore!);
  assert.equal(morphoOk.ok, true);
  assert.equal(morphoOk.discoveryComplete, true);
  assert.equal(morphoOk.markets.length, 2);
  const coreMerged = morphoOk.markets.find(m => m.isCore)!;
  assert.equal(coreMerged.source, 'onchain_rest');
  assert.equal(coreMerged.supplyUsd, 250_000, '链上实时存款优先于延迟 REST 存款');
  assert.equal(coreMerged.borrowApy, onchain.morphoCore!.borrowApy);
  const extraMerged = morphoOk.markets.find(m => !m.isCore)!;
  assert.equal(extraMerged.source, 'rest');
  assert.equal(extraMerged.loanSymbol, 'USDT');
  assert.equal(extraMerged.supplyUsd, 20_000);

  const morphoFallbackApy = await clients.fetchMorphoMarkets!(onchainNoIrm.morphoCore!);
  assert.ok((morphoFallbackApy.markets.find(m => m.isCore)!.borrowApy ?? 0) > 0, '链上 IRM 缺省时由 REST 回填 APY');

  // 3. Morpho REST 429 限流 -> 降级保留链上核心池并进入冷却
  restMode = '429';
  const morpho429 = await clients.fetchMorphoMarkets!(onchain.morphoCore!);
  assert.equal(morpho429.ok, true);
  assert.equal(morpho429.discoveryComplete, false);
  assert.equal(morpho429.markets.length, 1);
  assert.equal(morpho429.markets[0]!.supplyUsd, 250_000);
  assert.equal(morpho429.markets[0]!.borrowApy, onchain.morphoCore!.borrowApy, '纯链上降级仍保留链上实时 APY');

  // 冷却期内不再打 Morpho REST，直接回退链上核心池
  restMode = 'ok';
  const morphoCooldown = await clients.fetchMorphoMarkets!(onchain.morphoCore!);
  assert.equal(morphoCooldown.discoveryComplete, false);
  assert.ok(morphoCooldown.detail.includes('冷却中'));

  // 4. PT Transfer 日志扫描：超出 120 块自动截断并分成 3 段 × 40 块
  const ptScan = await clients.fetchPtTransfers!(22_000_201, 22_000_500);
  assert.equal(ptScan.truncated, true);
  assert.equal(ptScan.droppedBlocks, 180);
  assert.equal(ptScan.scannedFromBlock, 22_000_381);
  assert.equal(ptScan.scannedToBlock, 22_000_500);
  assert.equal(logChunks.filter(c => c.topic0 === ERC20_TRANSFER_TOPIC).length, 3);
  assert.equal(ptScan.events.length, 1);
  assert.equal(ptScan.events[0]!.amountPt, 320_000);
  assert.equal(ptScan.events[0]!.blockTimestamp, now - 600_000);
  assert.equal(ptScan.events[0]!.from, MARKET.toLowerCase());
  assert.equal(ptScan.events[0]!.to, BUYER_A);

  // 5. Morpho CreateMarket 日志扫描：仅保留 collateralToken === PT-stcUSD 的新市场
  const createScan = await clients.fetchMorphoCreateMarkets!(22_000_500, 22_000_500);
  assert.equal(createScan.events.length, 1);
  assert.equal(createScan.events[0]!.marketId, NEW_MARKET_ID);
  assert.equal(createScan.events[0]!.lltv, 0.915);
  assert.equal(createScan.events[0]!.oracle, NEW_ORACLE);
});

test('morpho_liquidity_active 源健康守卫：Morpho 断源/过期不触发也不误报恢复，API 降级时仅评估链上实时核心池', async () => {
  await withTempDir('tp-capyt-morpho-guard-', dir => {
    const t0 = CAP_YT_CAMPAIGN.startMs + 20 * 86_400_000;
    const notifications: string[] = [];
    const store = createCapYtStore({ dir });
    try {
      const engine = createCapYtAlertEngine({
        store,
        robotName: 'capyt-bot',
        notify: text => { notifications.push(text); return true; },
        now: () => t0,
      });
      engine.save({
        expectedRevision: 0,
        config: {
          ...DEFAULT_CAP_YT_ALERT_CONFIG,
          enabled: true,
          morphoNewMarketEnabled: false,
          morphoSupplyMinUsd: 100_000,
          ptBuyTxMinPt: null,
          ptBuy5mMinPt: null,
          impliedApyHighPct: null,
          impliedApyLowPct: null,
          underlyingApyHighPct: null,
          underlyingApyLowPct: null,
          cooldownMinutes: 5,
          hysteresisPct: 10,
        },
      });

      const coreLow = makeMorphoMarket({ marketId: CAP_YT_MORPHO_CORE_MARKET.marketId, isCore: true, supplyUsd: 20_000 });
      const coreHigh = makeMorphoMarket({ marketId: CAP_YT_MORPHO_CORE_MARKET.marketId, isCore: true, supplyUsd: 200_000 });
      const extraId = '0x' + 'ab'.repeat(32);
      const extraHigh = makeMorphoMarket({ marketId: extraId, isCore: false, source: 'rest', label: 'PT-stcUSD / USDT', supplyUsd: 250_000 });

      // 1) sources.morpho.ok === false 时即使缓存列表达标也严禁触发告警
      const deadSnap = makeSnapshot({ now: t0, morphoMarkets: [coreHigh, extraHigh] });
      deadSnap.sources.morpho = { ok: false, at: t0 - 300_000, error: 'Morpho 双失败' };
      engine.beginPollBatch();
      engine.evaluateSnapshot(deadSnap, [coreHigh, extraHigh], false, t0);
      engine.flushPollBatch(deadSnap, t0);
      assert.equal(notifications.length, 0, 'Morpho 源失效时不得触发 morpho_liquidity_active');

      // 2) Morpho API 降级（morpho.ok=true 但 error 非空、morphoDiscoveryComplete=false）：仅评估链上实时核心池，跳过旧非核心池
      const degradedSnap = makeSnapshot({ now: t0 + 10_000, morphoMarkets: [coreHigh, extraHigh] });
      degradedSnap.sources.morpho = { ok: true, at: t0 + 10_000, error: 'Morpho REST HTTP 500' };
      engine.beginPollBatch();
      engine.evaluateSnapshot(degradedSnap, [coreHigh, extraHigh], false, t0 + 10_000);
      engine.flushPollBatch(degradedSnap, t0 + 10_000);
      assert.equal(notifications.length, 1, '仅链上核心池触发告警，缓存非核心池必须被跳过');
      assert.ok(notifications[0]!.includes('PT-stcUSD / USDC'));
      assert.equal(notifications[0]!.includes('PT-stcUSD / USDT'), false);

      // 3) 随后 Morpho 源完全失效且核心池呈低值 -> 不得误发恢复通知
      const deadLowSnap = makeSnapshot({ now: t0 + 20_000, morphoMarkets: [coreLow] });
      deadLowSnap.sources.morpho = { ok: false, at: t0 + 10_000, error: 'Morpho 过期' };
      engine.beginPollBatch();
      engine.evaluateSnapshot(deadLowSnap, [coreLow], false, t0 + 20_000);
      engine.flushPollBatch(deadLowSnap, t0 + 20_000);
      assert.equal(notifications.length, 1, 'Morpho 断源时不得误发恢复通知');
    } finally {
      store.close();
    }
  });
});
