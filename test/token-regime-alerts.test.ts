// 币种阶段与见顶见底研判（tokenRegime）飞书告警引擎单元测试：
// 覆盖 4 类告警触发、CEX 内部归集屏蔽与大额充所幂等去重、同集合按币 OI 骤降校验、
// 资金费率坍塌多所校验、冷却抑制、409 stale_revision 乐观锁、测试卡片 60s 冷却。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import type { FeishuCard } from '../src/service/feishu-card.ts';
import {
  createTokenRegimeAlertEngine,
  DEFAULT_TOKEN_REGIME_ALERT_CONFIG,
} from '../src/token-regime/alerts.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import type { OnchainTransferRecord } from '../src/token-regime/types.ts';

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
