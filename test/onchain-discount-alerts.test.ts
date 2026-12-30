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
