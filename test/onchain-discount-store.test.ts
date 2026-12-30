import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCuratedTargets } from '../src/onchain-discount/registry.ts';
import { openOnchainDiscountStore } from '../src/onchain-discount/store.ts';
import type { OnchainDiscountSnapshotRow } from '../src/onchain-discount/types.ts';

function makeSnapshot(targetId: string, ts: number, supplyRaw: string, discountPct: number): OnchainDiscountSnapshotRow {
  return {
    targetId,
    ts,
    spotRefPriceUsd: 160,
    spotQuorum: 'multi_venue',
    onchainExchangeRate: null,
    fairPriceUsd: 160,
    onchainPriceUsd: 160 * (1 - discountPct / 100),
    discountPct,
    totalLiquidityUsd: 1_500_000,
    volumeH1Usd: 500_000,
    volumeH24Usd: 3_000_000,
    sellPressureM5: 0.7,
    sellPressureH1: 0.65,
    volumeSpikeRatio: 4,
    totalSupplyRaw: supplyRaw,
    totalSupplyFormatted: Number(supplyRaw) / 1e9,
    supplyDelta15mPct: 0,
    supplyDelta1hPct: 0,
    supplyDelta24hPct: 0,
    mintUsd1h: 0,
    mintToLiquidityRatio: 0,
    verdict: discountPct >= 1.5 ? 'dump' : 'normal',
    confidence: 'high',
    summary: 'test',
    evidence: {
      has15mBaseline: true,
      has1hBaseline: true,
      has24hBaseline: true,
      supplyDelta15mPct: 0,
      supplyDelta1hPct: 0,
      supplyDelta24hPct: 0,
      exchangeRateDelta24hPct: null,
      supplyFresh: true,
      spotQuorum: 'multi_venue',
      spotDispersionPct: 0.1,
      totalLiquidityUsd: 1_500_000,
      sellPressureM5: 0.7,
      sellPressureH1: 0.65,
      volumeSpikeRatio: 4,
      volumeToLiquidity1h: 0.33,
      mintStatus: 'ok',
      mintEventCount1h: 0,
      mintAmount1h: 0,
      mintUsd1h: 0,
      mintPctOfSupply1h: 0,
      mintToLiquidityRatio: 0,
      mintedSoldRatio: null,
      contractPaused: false,
      reasons: [],
      missingEvidence: [],
    },
  };
}

test('SQLite 存储支持 BigInt 原始字符串、基线查询、24h 降采样、14d 清理与重启恢复', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-od-store-'));
  try {
    const now = 1_767_100_000_000;
    const store1 = openOnchainDiscountStore(dir);
    store1.ensureCuratedTargets(buildCuratedTargets(now));
    const wtao = store1.getTarget('curated:1:wtao');
    assert.ok(wtao);
    assert.equal(wtao.decimals, 9);

    // 写入 15 天前（应被清理）、28 小时前同 5 分钟桶两条（应降采样保留较新条且落在 24h–30h 基线窗口内）、2 小时前、20 分钟前和当前点
    const bucketBase = Math.floor((now - 28 * 3_600_000) / 300_000) * 300_000;
    store1.insertSnapshots([
      makeSnapshot(wtao.id, now - 15 * 24 * 3_600_000, '180000000000000', 0.1),
      makeSnapshot(wtao.id, bucketBase + 10_000, '190000000000000', 0.2),
      makeSnapshot(wtao.id, bucketBase + 60_000, '191000000000000', 0.3),
      makeSnapshot(wtao.id, now - 2 * 3_600_000, '200000000000000', 0.4),
      makeSnapshot(wtao.id, now - 20 * 60_000, '201000000000000', 1.2),
      makeSnapshot(wtao.id, now, '205000000000000', 5.0),
    ]);

    const baselines = store1.readSupplyBaselines(wtao.id, now);
    assert.equal(baselines.supplyRaw15m, '201000000000000');
    assert.equal(baselines.supplyRaw1h, '200000000000000');
    assert.equal(baselines.supplyRaw24h, '191000000000000');

    const pruned = store1.pruneAndDownsample(now);
    assert.equal(pruned.deletedSnapshots, 2); // 1 条超过 14 天 + 1 条 5 分钟桶内旧点

    // 新增自定义标的并保存重启
    const custom = store1.saveTarget({
      anchorSymbol: 'NEAR',
      tokenSymbol: 'wNEAR',
      chainId: 1,
      tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
      decimals: 24,
      category: 'bridged',
      protocol: 'Rainbow Bridge',
    }, now);
    assert.equal(custom.origin, 'custom');

    // 内置 curated 不可删除
    assert.throws(() => store1.deleteTarget(wtao.id), /不可删除/);

    store1.close();

    // 重启后状态完整保留
    const store2 = openOnchainDiscountStore(dir);
    assert.ok(store2.getTarget(custom.id));
    assert.equal(store2.latestSnapshotsMap().get(wtao.id)?.totalSupplyRaw, '205000000000000');
    const series14d = store2.readDetailSeries(wtao.id, '14d', now);
    assert.equal(series14d.length, 4);
    assert.equal(store2.deleteTarget(custom.id), true);
    assert.equal(store2.getTarget(custom.id), null);
    store2.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore Windows temp handle lag */ }
  }
});

test('P1-2: 供给与 LST 汇率基线受最旧时间窗口约束，停机数日后不误用陈旧历史算作 15m/1h/24h 急性跳变', () => {
  const store = openOnchainDiscountStore(':memory:');
  const now = 1_767_500_000_000;
  store.ensureCuratedTargets(buildCuratedTargets(now));
  const wstEthId = 'curated:1:wsteth';

  // 仅写入 3 天前（72 小时前）的旧快照，模拟停机 3 天后重启
  store.insertSnapshots([{
    ...makeSnapshot(wstEthId, now - 72 * 3_600_000, '2500000000000000000000000', 0.1),
    onchainExchangeRate: 1.15,
  }]);

  const staleBaselines = store.readSupplyBaselines(wstEthId, now);
  assert.equal(staleBaselines.supplyRaw15m, null, '72h 前快照不得充当 15m 基线');
  assert.equal(staleBaselines.supplyRaw1h, null, '72h 前快照不得充当 1h 基线');
  assert.equal(staleBaselines.supplyRaw24h, null, '72h 前快照不得充当 24h 基线');
  assert.equal(staleBaselines.exchangeRate24h, null, '72h 前汇率不得充当 24h 汇率基线');

  // 补齐窗口内有效历史后正确命中
  store.insertSnapshots([
    { ...makeSnapshot(wstEthId, now - 25 * 3_600_000, '2900000000000000000000000', 0.1), onchainExchangeRate: 1.198 },
    { ...makeSnapshot(wstEthId, now - 75 * 60_000, '2950000000000000000000000', 0.1), onchainExchangeRate: 1.2 },
    { ...makeSnapshot(wstEthId, now - 20 * 60_000, '2980000000000000000000000', 0.1), onchainExchangeRate: 1.201 },
  ]);
  const freshBaselines = store.readSupplyBaselines(wstEthId, now);
  assert.equal(freshBaselines.supplyRaw15m, '2980000000000000000000000');
  assert.equal(freshBaselines.supplyRaw1h, '2950000000000000000000000');
  assert.equal(freshBaselines.supplyRaw24h, '2900000000000000000000000');
  assert.equal(freshBaselines.exchangeRate24h, 1.198);

  store.close();
});

test('P1-9 / P2-3: 自定义标的拒绝无 rateSpec 的 lst_exchange_rate，支持更新链地址且内置标的保留 fixedCap', () => {
  const store = openOnchainDiscountStore(':memory:');
  const now = 1_767_500_000_000;
  store.ensureCuratedTargets(buildCuratedTargets(now));

  assert.throws(
    () => store.saveTarget({
      anchorSymbol: 'ETH',
      tokenSymbol: 'customLST',
      chainId: 1,
      tokenAddress: '0x2222222222222222222222222222222222222222',
      decimals: 18,
      category: 'lst_exchange_rate',
    }, now),
    /暂不支持汇率型 LST/,
  );

  const created = store.saveTarget({
    anchorSymbol: 'NEAR',
    tokenSymbol: 'wNEAR',
    chainId: 1,
    tokenAddress: '0x85f17cf997934a597031b2e18a9ab6ebd4b9f6a4',
    decimals: 24,
    category: 'bridged',
  }, now);
  const updated = store.saveTarget({
    id: created.id,
    anchorSymbol: 'NEAR',
    tokenSymbol: 'wNEAR',
    chainId: 42161,
    tokenAddress: '0x3333333333333333333333333333333333333333',
    decimals: 24,
    category: 'bridged',
  }, now + 1000);
  assert.equal(updated.chainId, 42161);
  assert.equal(updated.tokenAddress, '0x3333333333333333333333333333333333333333');

  const wtaoOrig = store.getTarget('curated:1:wtao')!;
  const toggled = store.saveTarget({
    id: wtaoOrig.id,
    anchorSymbol: wtaoOrig.anchorSymbol,
    tokenSymbol: wtaoOrig.tokenSymbol,
    chainId: wtaoOrig.chainId,
    tokenAddress: wtaoOrig.tokenAddress,
    decimals: wtaoOrig.decimals,
    category: wtaoOrig.category,
    enabled: false,
  }, now + 2000);
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.fixedCap, wtaoOrig.fixedCap);

  const toggledCap = store.saveTarget({
    id: wtaoOrig.id,
    anchorSymbol: wtaoOrig.anchorSymbol,
    tokenSymbol: wtaoOrig.tokenSymbol,
    chainId: wtaoOrig.chainId,
    tokenAddress: wtaoOrig.tokenAddress,
    decimals: wtaoOrig.decimals,
    category: wtaoOrig.category,
    fixedCap: !wtaoOrig.fixedCap,
  }, now + 3000);
  assert.equal(toggledCap.fixedCap, !wtaoOrig.fixedCap);
  store.close();
});

test('v0.431.1: ensureCuratedTargets 在内置合约地址修正后原地更新并清理错址残留快照', () => {
  const store = openOnchainDiscountStore(':memory:');
  const now = 1_767_500_000_000;
  const seedsOld = buildCuratedTargets(now).map(t => (
    t.id === 'curated:1:wtao' ? { ...t, tokenAddress: '0x77e06c9eccf2e797fd462a92b6d7642ef89b0a44' } : t
  ));
  store.ensureCuratedTargets(seedsOld);
  store.insertSnapshots([makeSnapshot('curated:1:wtao', now - 60_000, '0', 0)]);
  assert.equal(store.latestSnapshotsMap().has('curated:1:wtao'), true);

  store.ensureCuratedTargets(buildCuratedTargets(now + 10_000));
  assert.equal(store.getTarget('curated:1:wtao')?.tokenAddress, '0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44');
  assert.equal(store.latestSnapshotsMap().has('curated:1:wtao'), false, '地址修正后应清除旧错址残留快照');
  store.close();
});
