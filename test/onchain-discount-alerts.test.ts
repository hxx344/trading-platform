import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createOnchainDiscountAlertEngine,
  parseAlertConfigBody,
} from '../src/onchain-discount/alerts.ts';
import { buildCuratedTargets } from '../src/onchain-discount/registry.ts';
import { openOnchainDiscountStore } from '../src/onchain-discount/store.ts';
import type { AttributionVerdict, OnchainDiscountSnapshotRow } from '../src/onchain-discount/types.ts';
import type { FeishuCard } from '../src/service/feishu-card.ts';

const BASE_TS = 1_767_100_000_000;
const wtao = buildCuratedTargets(BASE_TS).find(t => t.id === 'curated:1:wtao')!;

function makeRow(ts: number, discountPct: number | null, verdict: AttributionVerdict, overrides: Partial<OnchainDiscountSnapshotRow> = {}): OnchainDiscountSnapshotRow {
  return {
    targetId: wtao.id,
    ts,
    spotRefPriceUsd: 160,
    spotQuorum: 'multi_venue',
    onchainExchangeRate: null,
    fairPriceUsd: discountPct !== null ? 160 : null,
    onchainPriceUsd: discountPct !== null ? 160 * (1 - discountPct / 100) : null,
    discountPct,
    totalLiquidityUsd: 1_500_000,
    volumeH1Usd: 800_000,
    volumeH24Usd: 3_000_000,
    sellPressureM5: 0.72,
    sellPressureH1: 0.7,
    volumeSpikeRatio: 6.4,
    totalSupplyRaw: '200000000000000',
    totalSupplyFormatted: 200_000,
    supplyDelta15mPct: 0,
    supplyDelta1hPct: verdict === 'mint_and_dump' ? 8.5 : verdict === 'overmint' ? 35 : 0,
    supplyDelta24hPct: verdict === 'mint_and_dump' ? 8.5 : 0,
    mintUsd1h: verdict === 'mint_and_dump' ? 2_500_000 : 0,
    mintToLiquidityRatio: verdict === 'mint_and_dump' ? 1.66 : 0,
    verdict,
    confidence: 'high',
    summary: `测试归因：${verdict}`,
    evidence: {
      has15mBaseline: true,
      has1hBaseline: true,
      has24hBaseline: true,
      supplyDelta15mPct: 0,
      supplyDelta1hPct: verdict === 'mint_and_dump' ? 8.5 : 0,
      supplyDelta24hPct: 0,
      exchangeRateDelta24hPct: null,
      supplyFresh: true,
      spotQuorum: 'multi_venue',
      spotDispersionPct: 0.1,
      totalLiquidityUsd: 1_500_000,
      sellPressureM5: 0.72,
      sellPressureH1: 0.7,
      volumeSpikeRatio: 6.4,
      volumeToLiquidity1h: 0.53,
      mintStatus: 'ok',
      mintEventCount1h: verdict === 'mint_and_dump' ? 3 : 0,
      mintAmount1h: verdict === 'mint_and_dump' ? 17_000 : 0,
      mintUsd1h: verdict === 'mint_and_dump' ? 2_500_000 : 0,
      mintPctOfSupply1h: verdict === 'mint_and_dump' ? 8.5 : 0,
      mintToLiquidityRatio: verdict === 'mint_and_dump' ? 1.66 : 0,
      mintedSoldRatio: verdict === 'mint_and_dump' ? 0.9 : null,
      contractPaused: false,
      reasons: ['测试证据'],
      missingEvidence: [],
    },
    ...overrides,
  };
}

test('告警配置严格校验恢复阈值必须小于触发阈值', () => {
  assert.throws(
    () => parseAlertConfigBody({
      enabled: true,
      minDiscountPct: 3,
      recoverDiscountPct: 3,
      minLiquidityUsd: 100_000,
      overmintSupplyJumpPct: 5,
      alertVerdicts: ['dump'],
      cooldownMinutes: 30,
      includeStablecoins: false,
      notifyRecovery: true,
    }),
    /严格小于/,
  );
});

test('默认关闭不推送；开启后支持迟滞触发、归因升级突破冷却、缺数不误恢复与双新鲜帧恢复', () => {
  let now = BASE_TS;
  const sent: { text: string; card?: FeishuCard }[] = [];
  const store = openOnchainDiscountStore(':memory:');
  store.ensureCuratedTargets([wtao]);

  const engine = createOnchainDiscountAlertEngine({
    store,
    robotName: '行情告警机器人',
    outboxAvailable: true,
    notify: (text, card) => {
      sent.push({ text, card });
      return true;
    },
    clock: () => now,
  });

  // 默认关闭
  assert.equal(engine.getConfig().enabled, false);
  assert.equal(engine.evaluateSnapshot(wtao, makeRow(now, 6.0, 'dump'), now).action, 'none');
  assert.equal(sent.length, 0);

  // 开启告警（触发 3.0%，恢复 1.5%，冷却 30 分钟）
  engine.saveConfig({
    enabled: true,
    minDiscountPct: 3.0,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5.0,
    alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
    cooldownMinutes: 30,
    includeStablecoins: false,
    notifyRecovery: true,
  });

  // 1) 首次触发纯砸盘（橙卡）
  const r1 = engine.evaluateSnapshot(wtao, makeRow(now, 4.5, 'dump'), now);
  assert.equal(r1.action, 'triggered');
  assert.equal(sent.length, 1);
  assert.equal((sent[0]!.card as { header?: { template?: string } })?.header?.template, 'orange');

  // 2) 冷却期内同级别 dump 被抑制
  now += 60_000;
  const r2 = engine.evaluateSnapshot(wtao, makeRow(now, 5.2, 'dump'), now);
  assert.equal(r2.action, 'none');
  assert.equal(sent.length, 1);

  // 3) 冷却期内归因升级为 mint_and_dump -> 突破冷却立即发红卡！
  now += 60_000;
  const r3 = engine.evaluateSnapshot(wtao, makeRow(now, 8.0, 'mint_and_dump'), now);
  assert.equal(r3.action, 'upgraded');
  assert.equal(sent.length, 2);
  assert.equal((sent[1]!.card as { header?: { template?: string } })?.header?.template, 'red');

  // 4) L228：断源缺价绝不误恢复
  now += 60_000;
  const r4 = engine.evaluateSnapshot(wtao, makeRow(now, null, 'inconclusive', { spotQuorum: 'unavailable' }), now);
  assert.equal(r4.action, 'stale_ignored');
  assert.equal(engine.view().activeCount, 1);
  assert.equal(sent.length, 2);

  // 5) 连续 2 次新鲜正常样本（<= 1.5%）才确认恢复并发绿卡
  now += 60_000;
  const r5 = engine.evaluateSnapshot(wtao, makeRow(now, 0.8, 'normal'), now);
  assert.equal(r5.action, 'none'); // 仅 1 帧恢复防抖中
  assert.equal(engine.view().activeCount, 1);

  now += 60_000;
  const r6 = engine.evaluateSnapshot(wtao, makeRow(now, 0.5, 'normal'), now);
  assert.equal(r6.action, 'recovered');
  assert.equal(engine.view().activeCount, 0);
  assert.equal(sent.length, 3);
  assert.equal((sent[2]!.card as { header?: { template?: string } })?.header?.template, 'green');

  store.close();
});

test('P1-4 / P1-5 / P2-4: coingecko_fallback 不触发误恢复，stale_ignored 快照绝不越界升级，升级后刷新冷却防紧邻重复提醒', () => {
  const store = openOnchainDiscountStore(':memory:');
  let now = BASE_TS;
  store.ensureCuratedTargets(buildCuratedTargets(now));
  const sent: Array<{ text: string; card?: FeishuCard }> = [];

  const engine = createOnchainDiscountAlertEngine({
    store,
    robotName: '行情告警机器人',
    outboxAvailable: true,
    clock: () => now,
    notify: (text, card) => {
      sent.push({ text, card });
      return true;
    },
  });

  engine.saveConfig({
    enabled: true,
    minDiscountPct: 3.0,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5.0,
    alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
    cooldownMinutes: 30,
    includeStablecoins: false,
    notifyRecovery: true,
  });

  // 1) t=0 触发 dump 告警
  const r1 = engine.evaluateSnapshot(wtao, makeRow(now, 6.0, 'dump'), now);
  assert.equal(r1.action, 'triggered');
  assert.equal(engine.view().activeCount, 1);

  // 2) P1-4: 所有 CEX 断源退化为 coingecko_fallback 且折价显示 0.5%，连续 3 帧绝不可误发恢复
  for (let i = 1; i <= 3; i++) {
    now += 60_000;
    const cgFallback = engine.evaluateSnapshot(wtao, makeRow(now, 0.5, 'normal', { spotQuorum: 'coingecko_fallback' }), now);
    assert.notEqual(cgFallback.action, 'recovered');
  }
  assert.equal(engine.view().activeCount, 1, 'coingecko_fallback 不应清除活跃告警');
  assert.equal(sent.length, 1);

  // 3) P1-5: 收到 10 分钟前过期快照携带 overmint，必须返回 stale_ignored 且绝不触发 upgraded 红卡
  now += 60_000;
  const staleUpgrade = engine.evaluateSnapshot(wtao, makeRow(now - 10 * 60_000, 12.0, 'overmint'), now);
  assert.equal(staleUpgrade.action, 'stale_ignored');
  assert.equal(sent.length, 1, '过期快照不得越界发出升级卡片');

  // 4) P2-4: t=29m 收到新鲜 mint_and_dump 升级红卡；t=31m（原 30m 冷却点后 1m）不再紧邻触发 reminded
  now = BASE_TS + 29 * 60_000;
  const upgraded = engine.evaluateSnapshot(wtao, makeRow(now, 15.0, 'mint_and_dump'), now);
  assert.equal(upgraded.action, 'upgraded');
  assert.equal(sent.length, 2);

  now = BASE_TS + 31 * 60_000;
  const rightAfterUpgrade = engine.evaluateSnapshot(wtao, makeRow(now, 15.0, 'mint_and_dump'), now);
  assert.equal(rightAfterUpgrade.action, 'none', '升级后应刷新冷却基点，不得在 2 分钟后立即重复 reminded');
  assert.equal(sent.length, 2);

  // 5) removeTarget 清理活跃计数
  engine.removeTarget(wtao.id);
  assert.equal(engine.view().activeCount, 0);
  store.close();
});

test('P2-7: supplyEmergency 高危超发触发与恢复、活跃态流动性跌破门槛不误恢复及重启恢复迟滞状态', () => {
  const store = openOnchainDiscountStore(':memory:');
  let now = BASE_TS;
  store.ensureCuratedTargets(buildCuratedTargets(now));
  const sent: string[] = [];

  const makeEngine = () => createOnchainDiscountAlertEngine({
    store,
    robotName: '行情告警机器人',
    outboxAvailable: true,
    clock: () => now,
    notify: text => { sent.push(text); return true; },
  });

  const engine1 = makeEngine();
  engine1.saveConfig({
    enabled: true,
    minDiscountPct: 3.0,
    recoverDiscountPct: 1.5,
    minLiquidityUsd: 100_000,
    overmintSupplyJumpPct: 5.0,
    alertVerdicts: ['overmint', 'mint_and_dump', 'rate_anomaly', 'dump'],
    cooldownMinutes: 30,
    includeStablecoins: false,
    notifyRecovery: true,
  });

  // 1) 即使折价仅 0.2%（尚未砸盘），overmint 仍通过 supplyEmergency 立即触发
  const em = engine1.evaluateSnapshot(wtao, makeRow(now, 0.2, 'overmint'), now);
  assert.equal(em.action, 'triggered');
  assert.equal(engine1.view().activeCount, 1);

  // 2) 活跃态下池子流动性跌破门槛（$10k < $100k）绝不误报恢复
  now += 60_000;
  const lowLiq1 = engine1.evaluateSnapshot(wtao, makeRow(now, 0.4, 'normal', { totalLiquidityUsd: 10_000 }), now);
  now += 60_000;
  const lowLiq2 = engine1.evaluateSnapshot(wtao, makeRow(now, 0.4, 'normal', { totalLiquidityUsd: 10_000 }), now);
  assert.notEqual(lowLiq1.action, 'recovered');
  assert.notEqual(lowLiq2.action, 'recovered');
  assert.equal(engine1.view().activeCount, 1);

  // 3) 模拟服务重启：重建 engine 实例应从 SQLite 恢复活跃状态，且随后两帧正常高流动性快照才触发恢复
  const engine2 = makeEngine();
  assert.equal(engine2.view().activeCount, 1);
  now += 60_000;
  assert.equal(engine2.evaluateSnapshot(wtao, makeRow(now, 0.5, 'normal'), now).action, 'none');
  now += 60_000;
  assert.equal(engine2.evaluateSnapshot(wtao, makeRow(now, 0.4, 'normal'), now).action, 'recovered');
  assert.equal(engine2.view().activeCount, 0);
  store.close();
});
