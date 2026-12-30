import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCuratedTargets } from '../../src/onchain-discount/registry.ts';
import {
  DEFAULT_ONCHAIN_DISCOUNT_FILTERS,
  buildAlertConfigPayload,
  buildCustomTargetPayload,
  filterAndSortItems,
  initialCustomTargetForm,
} from '../src/onchain-discount/onchain-discount-form.ts';

const NOW = 1_767_100_000_000;
const curated = buildCuratedTargets(NOW);
const wtao = curated.find(t => t.id === 'curated:1:wtao');
const usdc = curated.find(t => t.id === 'curated:1:usdc');
const wsteth = curated.find(t => t.id === 'curated:1:wsteth');

function makeItem(target, verdict, discountPct, liquidityUsd) {
  return {
    target,
    latest: {
      targetId: target.id,
      ts: NOW,
      spotRefPriceUsd: 160,
      spotQuorum: 'multi_venue',
      onchainExchangeRate: null,
      fairPriceUsd: 160,
      onchainPriceUsd: 160 * (1 - discountPct / 100),
      discountPct,
      totalLiquidityUsd: liquidityUsd,
      volumeH1Usd: 500_000,
      volumeH24Usd: 3_000_000,
      sellPressureM5: 0.7,
      sellPressureH1: 0.7,
      volumeSpikeRatio: 4,
      totalSupplyRaw: '200000000000000',
      totalSupplyFormatted: 200_000,
      supplyDelta15mPct: 0,
      supplyDelta1hPct: verdict === 'mint_and_dump' ? 7.5 : 0,
      supplyDelta24hPct: verdict === 'mint_and_dump' ? 7.5 : 0,
      mintUsd1h: verdict === 'mint_and_dump' ? 2_000_000 : 0,
      mintToLiquidityRatio: verdict === 'mint_and_dump' ? 1.5 : 0,
      verdict,
      confidence: 'high',
      summary: verdict,
      evidence: {
        has15mBaseline: true, has1hBaseline: true, has24hBaseline: true,
        supplyDelta15mPct: 0, supplyDelta1hPct: 0, supplyDelta24hPct: 0,
        exchangeRateDelta24hPct: null, supplyFresh: true, spotQuorum: 'multi_venue',
        spotDispersionPct: 0.1, totalLiquidityUsd: liquidityUsd,
        sellPressureM5: 0.7, sellPressureH1: 0.7, volumeSpikeRatio: 4, volumeToLiquidity1h: 0.5,
        mintStatus: 'ok', mintEventCount1h: 0, mintAmount1h: 0, mintUsd1h: 0,
        mintPctOfSupply1h: 0, mintToLiquidityRatio: 0, mintedSoldRatio: null,
        contractPaused: false, reasons: [], missingEvidence: [],
      },
    },
    spot: null,
    dex: null,
    mintForensics: null,
    stale: false,
    updatedAt: NOW,
  };
}

test('filterAndSortItems 默认隐藏稳定币，按风险严重度排序并支持切入稳定币', () => {
  const items = [
    makeItem(wsteth, 'normal', 0.2, 50_000_000),
    makeItem(usdc, 'overmint', 1.0, 200_000_000),
    makeItem(wtao, 'mint_and_dump', 38.0, 1_500_000),
  ];
  const defaultList = filterAndSortItems(items, DEFAULT_ONCHAIN_DISCOUNT_FILTERS);
  assert.deepEqual(defaultList.map(i => i.target.id), [wtao.id, wsteth.id]);

  const withStable = filterAndSortItems(items, { ...DEFAULT_ONCHAIN_DISCOUNT_FILTERS, showStablecoins: true });
  assert.deepEqual(withStable.map(i => i.target.id), [usdc.id, wtao.id, wsteth.id]);
});

test('buildAlertConfigPayload 校验恢复阈值严格小于触发阈值且归因非空', () => {
  const bad = buildAlertConfigPayload({
    enabled: true,
    minDiscountPct: '3',
    recoverDiscountPct: '3.5',
    minLiquidityUsd: '100000',
    overmintSupplyJumpPct: '5',
    cooldownMinutes: '30',
    alertVerdicts: ['overmint'],
    includeStablecoins: false,
    notifyRecovery: true,
  });
  assert.equal(bad.ok, false);

  const ok = buildAlertConfigPayload({
    enabled: true,
    minDiscountPct: '4.5',
    recoverDiscountPct: '1.5',
    minLiquidityUsd: '250000',
    overmintSupplyJumpPct: '6',
    cooldownMinutes: '15',
    alertVerdicts: ['overmint', 'mint_and_dump'],
    includeStablecoins: false,
    notifyRecovery: true,
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.payload.minDiscountPct, 4.5);
    assert.equal(ok.payload.cooldownMinutes, 15);
  }
});

test('buildCustomTargetPayload 校验 EVM/Solana 地址、精度和规范化输出', () => {
  const base = initialCustomTargetForm();
  const invalidEvm = buildCustomTargetPayload({ ...base, anchorSymbol: 'TAO', tokenSymbol: 'wTAO', tokenAddress: '0x123' });
  assert.equal(invalidEvm.ok, false);

  const validEvm = buildCustomTargetPayload({
    ...base,
    anchorSymbol: 'tao',
    tokenSymbol: 'wtao',
    chainId: '1',
    tokenAddress: '0x77E06c9eCCf2E797fd462A92B6D7642EF85b0A44',
    decimals: '9',
    category: 'bridged',
    protocol: 'Tao Bridge',
  });
  assert.equal(validEvm.ok, true);
  if (validEvm.ok) {
    assert.equal(validEvm.payload.anchorSymbol, 'TAO');
    assert.equal(validEvm.payload.tokenAddress, '0x77e06c9eccf2e797fd462a92b6d7642ef85b0a44');
    assert.equal(validEvm.payload.decimals, 9);
  }

  const rejectedCustomLst = buildCustomTargetPayload({
    ...base,
    anchorSymbol: 'SOL',
    tokenSymbol: 'JitoSOL',
    chainId: 'solana',
    tokenAddress: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
    decimals: '9',
    category: 'lst_exchange_rate',
  });
  assert.equal(rejectedCustomLst.ok, false);
  if (!rejectedCustomLst.ok) {
    assert.match(rejectedCustomLst.error, /暂不支持汇率型 LST/);
  }

  const validSol = buildCustomTargetPayload({
    ...base,
    anchorSymbol: 'SOL',
    tokenSymbol: 'wSOL',
    chainId: 'solana',
    tokenAddress: 'J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn',
    decimals: '9',
    category: 'wrapped',
  });
  assert.equal(validSol.ok, true);
});
